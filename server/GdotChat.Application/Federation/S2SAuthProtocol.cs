using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Options;
using NSec.Cryptography;

namespace GdotChat.Application.Federation;

public static class S2SHeaders
{
    public const string Origin = "X-Gdot-Origin";
    public const string Destination = "X-Gdot-Destination";
    public const string Timestamp = "X-Gdot-Timestamp";
    public const string Nonce = "X-Gdot-Nonce";
    public const string Signature = "X-Gdot-Signature";
    public const string IdempotencyKey = "X-Gdot-Idempotency-Key";
}

public sealed record S2SSignedHeaders(
    string OriginDomain,
    string DestinationDomain,
    long TimestampMs,
    string Nonce,
    string SignatureBase64);

public sealed record S2SVerificationResult(
    bool IsValid,
    int HttpStatusCode,
    string? ErrorCode,
    string? ErrorMessage,
    string? AuthenticatedOriginDomain = null);

/// <summary>
/// Round 9 S2S request signing and verification (<c>gdot/s2s-req/v1</c>).
/// Signs:
/// <code>
/// gdot/s2s-req/v1\n
/// METHOD\n
/// PATH_AND_QUERY\n
/// SHA256_BODY_HEX\n
/// ORIGIN_DOMAIN\n
/// DEST_DOMAIN\n
/// TIMESTAMP_MS\n
/// NONCE
/// </code>
/// </summary>
public static class S2SRequestSigner
{
    public const string ProtocolDomain = "gdot/s2s-req/v1";

    public static byte[] BuildCanonicalBytes(
        string method,
        string pathAndQuery,
        ReadOnlySpan<byte> bodyBytes,
        string originDomain,
        string destinationDomain,
        long timestampMs,
        string nonce)
    {
        var bodyHash = Convert.ToHexString(SHA256.HashData(bodyBytes)).ToLowerInvariant();
        var canonical = string.Join('\n',
            ProtocolDomain,
            method.Trim().ToUpperInvariant(),
            pathAndQuery,
            bodyHash,
            originDomain,
            destinationDomain,
            timestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture),
            nonce);
        return Encoding.UTF8.GetBytes(canonical);
    }

    public static string GenerateNonce()
    {
        Span<byte> bytes = stackalloc byte[16];
        RandomNumberGenerator.Fill(bytes);
        return Convert.ToBase64String(bytes)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }

    public static S2SSignedHeaders Sign(
        IFederationSigner signer,
        string method,
        string pathAndQuery,
        ReadOnlySpan<byte> bodyBytes,
        string originDomain,
        string destinationDomain,
        DateTimeOffset? now = null,
        string? nonce = null)
    {
        var normOrigin = FederationDomain.NormalizeOrThrow(originDomain, nameof(originDomain));
        var normDest = FederationDomain.NormalizeOrThrow(destinationDomain, nameof(destinationDomain));
        var ts = (now ?? DateTimeOffset.UtcNow).ToUnixTimeMilliseconds();
        var useNonce = string.IsNullOrWhiteSpace(nonce) ? GenerateNonce() : nonce.Trim();

        var canonical = BuildCanonicalBytes(method, pathAndQuery, bodyBytes, normOrigin, normDest, ts, useNonce);
        var sig = signer.Sign(canonical);
        return new S2SSignedHeaders(normOrigin, normDest, ts, useNonce, Convert.ToBase64String(sig));
    }
}

public interface IS2SNonceCache
{
    /// <summary>
    /// Returns true if the nonce was NOT seen before and has now been recorded until <paramref name="expiresAt"/>.
    /// Returns false if the nonce was already seen (replay).
    /// </summary>
    bool TryRecord(string originDomain, string nonce, DateTimeOffset now, TimeSpan ttl);
}

public sealed class BoundedS2SNonceCache : IS2SNonceCache
{
    private readonly int _maxEntries;
    private readonly object _lock = new();
    private readonly Dictionary<string, DateTimeOffset> _entries = new(StringComparer.Ordinal);

    public BoundedS2SNonceCache(int maxEntries = 50_000)
    {
        _maxEntries = Math.Max(64, maxEntries);
    }

    public bool TryRecord(string originDomain, string nonce, DateTimeOffset now, TimeSpan ttl)
    {
        var key = $"{originDomain}\0{nonce}";
        lock (_lock)
        {
            if (_entries.TryGetValue(key, out var existingExpiry))
            {
                if (existingExpiry > now)
                    return false;
                _entries.Remove(key);
            }

            if (_entries.Count >= _maxEntries)
            {
                // Sweep expired first
                var expiredKeys = new List<string>();
                foreach (var kv in _entries)
                {
                    if (kv.Value <= now)
                        expiredKeys.Add(kv.Key);
                }
                foreach (var k in expiredKeys)
                    _entries.Remove(k);

                // If still at capacity, evict oldest ~10%
                if (_entries.Count >= _maxEntries)
                {
                    var toDrop = _entries
                        .OrderBy(kv => kv.Value)
                        .Take(Math.Max(1, _maxEntries / 10))
                        .Select(kv => kv.Key)
                        .ToList();
                    foreach (var k in toDrop)
                        _entries.Remove(k);
                }
            }

            _entries[key] = now.Add(ttl);
            return true;
        }
    }
}

public sealed class S2SRequestVerifier
{
    private readonly IFederationPeerRegistry _peerRegistry;
    private readonly IS2SNonceCache _nonceCache;
    private readonly PeerRateLimiter _rateLimiter;
    private readonly Func<DateTimeOffset> _clock;

    public S2SRequestVerifier(
        IFederationPeerRegistry peerRegistry,
        IS2SNonceCache nonceCache,
        PeerRateLimiter rateLimiter,
        Func<DateTimeOffset>? clock = null)
    {
        _peerRegistry = peerRegistry;
        _nonceCache = nonceCache;
        _rateLimiter = rateLimiter;
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    public S2SVerificationResult Verify(
        FederationOptions options,
        string method,
        string pathAndQuery,
        ReadOnlySpan<byte> bodyBytes,
        string? originHeader,
        string? destinationHeader,
        string? timestampHeader,
        string? nonceHeader,
        string? signatureHeader)
    {
        if (!options.Enabled)
        {
            return new S2SVerificationResult(false, 404, "FEDERATION_DISABLED", "Federation is disabled on this server.");
        }

        if (!FederationDomain.TryNormalize(options.ServerDomain, out var localDomain))
        {
            return new S2SVerificationResult(false, 500, "SERVER_MISCONFIGURED", "Local Federation:ServerDomain is invalid.");
        }

        if (!FederationDomain.TryNormalize(originHeader, out var originDomain))
        {
            return new S2SVerificationResult(false, 401, "INVALID_ORIGIN", "Missing or invalid X-Gdot-Origin header.");
        }

        if (!FederationDomain.TryNormalize(destinationHeader, out var destDomain) ||
            !string.Equals(destDomain, localDomain, StringComparison.Ordinal))
        {
            return new S2SVerificationResult(false, 403, "DESTINATION_MISMATCH", "X-Gdot-Destination does not match this server.");
        }

        var peer = _peerRegistry.GetEnabledPeer(originDomain);
        if (peer is null)
        {
            return new S2SVerificationResult(false, 403, "PEER_NOT_ALLOWED", $"Peer '{originDomain}' is not in the active allow-list.");
        }

        if (string.IsNullOrWhiteSpace(timestampHeader) ||
            !long.TryParse(timestampHeader.Trim(), System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var tsMs))
        {
            return new S2SVerificationResult(false, 401, "INVALID_TIMESTAMP", "Missing or invalid X-Gdot-Timestamp header.");
        }

        var now = _clock();
        var skewSec = Math.Max(5, options.ClockSkewSeconds);
        var reqTime = DateTimeOffset.FromUnixTimeMilliseconds(tsMs);
        if (Math.Abs((now - reqTime).TotalSeconds) > skewSec)
        {
            return new S2SVerificationResult(false, 401, "TIMESTAMP_SKEW", "Request timestamp is outside the allowed clock skew window.");
        }

        if (string.IsNullOrWhiteSpace(nonceHeader) || nonceHeader.Length is < 8 or > 128)
        {
            return new S2SVerificationResult(false, 401, "INVALID_NONCE", "Missing or invalid X-Gdot-Nonce header.");
        }

        var nonce = nonceHeader.Trim();

        if (string.IsNullOrWhiteSpace(signatureHeader))
        {
            return new S2SVerificationResult(false, 401, "MISSING_SIGNATURE", "Missing X-Gdot-Signature header.");
        }

        byte[] sigBytes;
        byte[] pubBytes;
        try
        {
            sigBytes = Convert.FromBase64String(signatureHeader.Trim());
            pubBytes = Convert.FromBase64String(peer.EffectivePublicKeyBase64.Trim());
        }
        catch (FormatException)
        {
            return new S2SVerificationResult(false, 401, "INVALID_SIGNATURE_FORMAT", "Signature or peer key is not valid Base64.");
        }

        if (sigBytes.Length != 64 || pubBytes.Length != 32)
        {
            return new S2SVerificationResult(false, 401, "INVALID_SIGNATURE_LENGTH", "Ed25519 signature must be 64 bytes and peer public key 32 bytes.");
        }

        var canonical = S2SRequestSigner.BuildCanonicalBytes(
            method, pathAndQuery, bodyBytes, originDomain, destDomain, tsMs, nonce);

        var pubKey = PublicKey.Import(SignatureAlgorithm.Ed25519, pubBytes, KeyBlobFormat.RawPublicKey);
        if (!SignatureAlgorithm.Ed25519.Verify(pubKey, canonical, sigBytes))
        {
            return new S2SVerificationResult(false, 401, "INVALID_SIGNATURE", "Ed25519 request signature verification failed.");
        }

        // Check replay cache AFTER signature verification so unauthenticated attackers cannot flood the nonce cache.
        var ttl = TimeSpan.FromSeconds(skewSec * 2 + 10);
        if (!_nonceCache.TryRecord(originDomain, nonce, now, ttl))
        {
            return new S2SVerificationResult(false, 401, "NONCE_REPLAY", "Request nonce has already been used.");
        }

        // Per-peer sliding window rate limit
        var limit = peer.MaxRequestsPerMinute ?? options.DefaultPeerRateLimitPerMinute;
        if (limit > 0 && !_rateLimiter.TryAcquire(originDomain, limit, now))
        {
            return new S2SVerificationResult(false, 429, "PEER_RATE_LIMITED", $"Peer '{originDomain}' exceeded rate limit.");
        }

        return new S2SVerificationResult(true, 200, null, null, originDomain);
    }
}
