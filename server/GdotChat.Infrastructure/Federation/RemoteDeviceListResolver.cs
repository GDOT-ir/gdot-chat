using System.Collections.Concurrent;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Application.Transparency;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// Fetches a remote user's signed device-list history over signed S2S, verifies the full MIK/DSK
/// signature & certificate chain (plus KT inclusion/checkpoint when peer.KtPublicKey is pinned),
/// and caches ONLY verified chains for a short bounded TTL. Fails closed on offline/invalid peers.
/// </summary>
public sealed class RemoteDeviceListResolver : IRemoteDeviceListResolver
{
    public const int PageSize = 64;
    public const int MaxPages = 16; // max 1024 versions per account
    public const int MaxCacheEntries = 4096;
    public static readonly TimeSpan DefaultCacheTtl = TimeSpan.FromMinutes(5);

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private sealed record CacheEntry(
        IReadOnlyList<ResolvedDeviceList> Lists,
        DateTimeOffset ExpiresAtUtc);

    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly IFederationPeerRegistry _peerRegistry;
    private readonly IFederationHttpClient _httpClient;
    private readonly IPeerRateLimiter _peerRateLimiter;
    private readonly IdentityClock _clock;
    private readonly TimeSpan _cacheTtl;
    private readonly ILogger<RemoteDeviceListResolver> _logger;
    private readonly ConcurrentDictionary<(string Domain, Guid UserId), CacheEntry> _cache = new();

    public RemoteDeviceListResolver(
        IOptionsMonitor<FederationOptions> options,
        IFederationPeerRegistry peerRegistry,
        IFederationHttpClient httpClient,
        IPeerRateLimiter peerRateLimiter,
        ILogger<RemoteDeviceListResolver> logger,
        IdentityClock? clock = null,
        TimeSpan? cacheTtl = null)
    {
        _options = options;
        _peerRegistry = peerRegistry;
        _httpClient = httpClient;
        _peerRateLimiter = peerRateLimiter;
        _logger = logger;
        _clock = clock ?? IdentityClock.System;
        _cacheTtl = cacheTtl ?? DefaultCacheTtl;
    }

    public async Task<DeviceListResolutionResult> ResolveAsync(
        Guid userId,
        string serverDomain,
        CancellationToken ct = default)
    {
        if (userId == Guid.Empty)
            return DeviceListResolutionResult.Fail(400, "INVALID_USER_ID");

        if (!FederationDomain.TryNormalize(serverDomain, out var domain))
            return DeviceListResolutionResult.Fail(400, "INVALID_SERVER_DOMAIN");

        var peer = _peerRegistry.GetEnabledPeer(domain);
        if (peer is null)
            return DeviceListResolutionResult.Fail(403, "PEER_NOT_ALLOWED", domain);

        var now = _clock.UtcNow;
        var cacheKey = (domain, userId);
        if (_cache.TryGetValue(cacheKey, out var cached) && cached.ExpiresAtUtc > now)
            return DeviceListResolutionResult.Success(cached.Lists);

        var maxPerMin = Math.Max(1, _options.CurrentValue.DefaultPeerRateLimitPerMinute);
        var fetched = new List<StoredDeviceListDto>();
        KtInclusionDto? latestInclusion = null;
        KtCheckpointDto? latestCheckpoint = null;
        long fromVersion = 1;

        for (var page = 0; page < MaxPages; page++)
        {
            if (!_peerRateLimiter.TryAcquire($"dl-fetch:{domain}", maxPerMin, now))
                return DeviceListResolutionResult.Fail(429, "PEER_RATE_LIMITED", domain);

            var path = $"/v1/s2s/users/by-id/{userId:D}/device-lists?fromVersion={fromVersion}&limit={PageSize}";
            S2SHttpResult res;
            try
            {
                res = await _httpClient.SendSignedAsync(domain, HttpMethod.Get, path, ct: ct);
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                _logger.LogWarning(ex, "SEC-73: remote device list fetch failed for {UserId}@{Domain}", userId, domain);
                return DeviceListResolutionResult.Fail(503, "REMOTE_DEVICE_LIST_UNAVAILABLE", domain);
            }

            if (res.StatusCode == 404)
                return DeviceListResolutionResult.Fail(404, "REMOTE_USER_DEVICE_LIST_NOT_FOUND", $"{userId}@{domain}");

            if (res.StatusCode == 429)
                return DeviceListResolutionResult.Fail(429, "PEER_RATE_LIMITED", domain);

            if (!res.IsSuccess)
                return DeviceListResolutionResult.Fail(503, "REMOTE_DEVICE_LIST_UNAVAILABLE", $"{domain}:{res.StatusCode}");

            S2SDeviceListsResponse? dto;
            try
            {
                dto = JsonSerializer.Deserialize<S2SDeviceListsResponse>(res.ResponseBody, JsonOpts);
            }
            catch (JsonException)
            {
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", "malformed json");
            }

            if (dto is null || dto.UserId != userId ||
                !FederationDomain.TryNormalize(dto.ServerDomain, out var respDomain) ||
                !string.Equals(respDomain, domain, StringComparison.Ordinal))
            {
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", "identity mismatch");
            }

            if (dto.Lists is null || dto.Lists.Count == 0)
                break;

            if (dto.Lists.Count > PageSize)
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", "page exceeded limit");

            fetched.AddRange(dto.Lists);
            latestInclusion = dto.KtInclusion;
            latestCheckpoint = dto.KtCheckpoint;

            if (dto.Lists.Count < PageSize || !dto.HasMore)
                break;

            var lastVer = dto.Lists[^1].Version;
            if (lastVer < fromVersion)
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", "non-monotonic version");
            fromVersion = lastVer + 1;
        }

        if (fetched.Count == 0)
            return DeviceListResolutionResult.Fail(404, "REMOTE_USER_DEVICE_LIST_NOT_FOUND", $"{userId}@{domain}");

        if (string.IsNullOrWhiteSpace(peer.KtPublicKey))
        {
            _logger.LogWarning(
                "SEC-73: federation peer {Domain} has no pinned KtPublicKey configured; verifying MIK/DSK device-list chain without KT proof.",
                domain);
        }

        var verify = VerifyChain(userId, fetched, latestInclusion, latestCheckpoint, peer);
        if (!verify.Ok)
            return verify;

        EvictIfFull(now);
        _cache[cacheKey] = new CacheEntry(verify.Lists!, now.Add(_cacheTtl));
        return verify;
    }

    private void EvictIfFull(DateTimeOffset now)
    {
        if (_cache.Count < MaxCacheEntries) return;
        foreach (var kv in _cache)
        {
            if (kv.Value.ExpiresAtUtc <= now)
                _cache.TryRemove(kv.Key, out _);
        }
        if (_cache.Count >= MaxCacheEntries)
        {
            var oldest = _cache.OrderBy(kv => kv.Value.ExpiresAtUtc).Take(Math.Max(1, MaxCacheEntries / 8)).Select(kv => kv.Key).ToList();
            foreach (var k in oldest)
                _cache.TryRemove(k, out _);
        }
    }

    public static DeviceListResolutionResult VerifyChain(
        Guid userId,
        IReadOnlyList<StoredDeviceListDto> rawLists,
        KtInclusionDto? inclusion,
        KtCheckpointDto? checkpoint,
        FederationPeerConfig? peer)
    {
        var verified = new List<ResolvedDeviceList>(rawLists.Count);
        byte[]? pinnedMik = null;
        byte[] expectedPrevHash = new byte[32];
        DeviceList? prevList = null;
        long expectedVersion = 1;

        foreach (var dto in rawLists)
        {
            if (dto.Version != expectedVersion)
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", $"expected version {expectedVersion}, got {dto.Version}");

            SignedDeviceList signed;
            byte[] listHash;
            byte[] claimedHash;
            try
            {
                var rawBytes = Convert.FromBase64String(dto.SignedDeviceListBase64);
                claimedHash = Convert.FromBase64String(dto.ListHashBase64);
                signed = DeviceListCodec.DecodeSigned(rawBytes);
                listHash = DeviceListHashing.ListHash(signed.Body);
            }
            catch (Exception)
            {
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", $"malformed device list v{dto.Version}");
            }

            if (!listHash.AsSpan().SequenceEqual(claimedHash))
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", $"listHash mismatch v{dto.Version}");

            var list = signed.List;
            if (list.AccountId != userId || list.Version != dto.Version)
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", $"account/version mismatch v{dto.Version}");

            if (!list.PrevHash.AsSpan().SequenceEqual(expectedPrevHash))
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", $"prevHash mismatch v{dto.Version}");

            if (expectedVersion == 1)
            {
                if (signed.Signer.Kind != ListSignerKind.MIK)
                    return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", "v1 must be MIK-signed");
                pinnedMik = list.MikPublic;
                if (!DeviceListSignatures.VerifyListSignatures(signed, pinnedMik, _ => null))
                    return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", "v1 MIK signature invalid");
            }
            else
            {
                if (!list.MikPublic.AsSpan().SequenceEqual(pinnedMik))
                    return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", $"MIK changed at v{dto.Version}");

                var prev = prevList!;
                if (!DeviceListSignatures.VerifyListSignatures(
                    signed,
                    pinnedMik,
                    id => prev.Devices.FirstOrDefault(d => d.DeviceId == id && DeviceListSignatures.IsActiveAt(d, list.IssuedAt))?.DskPublic))
                {
                    return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", $"signature invalid v{dto.Version}");
                }
            }

            if (!DeviceListSignatures.VerifyAllCerts(list))
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_DEVICE_LIST", $"certificate invalid v{dto.Version}");

            verified.Add(new ResolvedDeviceList(dto.Version, list.IssuedAt, listHash, signed.Body, list));
            expectedPrevHash = listHash;
            prevList = list;
            expectedVersion++;
        }

        if (peer is not null && !string.IsNullOrWhiteSpace(peer.KtPublicKey))
        {
            var latest = verified[^1];
            if (!VerifyKtInclusion(userId, latest, inclusion, checkpoint, peer.KtPublicKey))
                return DeviceListResolutionResult.Fail(400, "INVALID_REMOTE_KT_PROOF", "KT inclusion or STH signature invalid");
        }

        return DeviceListResolutionResult.Success(verified);
    }

    private static bool VerifyKtInclusion(
        Guid userId,
        ResolvedDeviceList latest,
        KtInclusionDto? inclusion,
        KtCheckpointDto? checkpoint,
        string ktPublicKeyBase64)
    {
        if (inclusion is null || inclusion.Head is null)
            return false;

        try
        {
            var ktPub = Convert.FromBase64String(ktPublicKeyBase64.Trim());
            var claimedListHash = Convert.FromBase64String(inclusion.ListHashBase64);
            if (!claimedListHash.AsSpan().SequenceEqual(latest.ListHash))
                return false;

            var head = inclusion.Head;
            var root = Convert.FromBase64String(head.RootHashBase64);
            var sig = Convert.FromBase64String(head.SignatureBase64);
            if (!Ed25519Verify.Verify(ktPub, KtMessages.SthMessage(head.TreeSize, root, head.IssuedAt), sig))
                return false;

            var proof = inclusion.AuditPathBase64.Select(Convert.FromBase64String).ToList();
            var leaf = KtMessages.LeafHash(userId, latest.Version, latest.ListHash, inclusion.IssuedAt);
            if (!MerkleTree.VerifyInclusion(inclusion.LeafIndex, inclusion.TreeSize, leaf, proof, root))
                return false;

            if (checkpoint?.Head is { } cpHead)
            {
                var cpRoot = Convert.FromBase64String(cpHead.RootHashBase64);
                var cpSig = Convert.FromBase64String(cpHead.SignatureBase64);
                if (!Ed25519Verify.Verify(ktPub, KtMessages.SthMessage(cpHead.TreeSize, cpRoot, cpHead.IssuedAt), cpSig))
                    return false;
            }

            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }
}
