using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Services;

/// <summary>
/// SEC-89: Pushes the home server's authoritative DeliveryAccessKeyHash (or empty string to clear)
/// to every participating remote peer server via signed S2S group sync, falling back to the durable
/// federated outbox if a peer push fails.
/// </summary>
public sealed class FederationGroupSyncPropagator : IGroupDeliveryAccessPropagator
{
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    private readonly AppDbContext _db;
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly IFederationHttpClient _httpClient;
    private readonly ILogger<FederationGroupSyncPropagator> _logger;

    public FederationGroupSyncPropagator(
        AppDbContext db,
        IOptionsMonitor<FederationOptions> options,
        IFederationHttpClient httpClient,
        ILogger<FederationGroupSyncPropagator> logger)
    {
        _db = db;
        _options = options;
        _httpClient = httpClient;
        _logger = logger;
    }

    public async Task PropagateAsync(Guid groupId, byte[]? deliveryAccessKeyHash, CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled || !FederationDomain.TryNormalize(opts.ServerDomain, out var ownDomain))
            return;

        var routes = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .Where(r => r.GroupId == groupId)
            .ToListAsync(ct);

        if (routes.Count == 0)
            return;

        // Only the group's anchored home server may propagate DeliveryAccessKeyHash to peers.
        if (!routes.All(r =>
                FederationDomain.TryNormalize(r.HomeServerDomain, out var rh) &&
                string.Equals(rh, ownDomain, StringComparison.Ordinal)))
        {
            return;
        }

        var remotePeers = routes
            .Select(r => r.RemoteServerDomain)
            .Where(d => FederationDomain.TryNormalize(d, out var nd) && !string.Equals(nd, ownDomain, StringComparison.Ordinal))
            .Select(d => FederationDomain.TryNormalize(d, out var nd) ? nd : d)
            .Distinct(StringComparer.Ordinal)
            .ToList();

        if (remotePeers.Count == 0)
            return;

        var memberDtos = routes
            .Select(r => new FederatedGroupMemberRouteDto(r.RemoteUserId, r.RemoteServerDomain, r.Role, r.LeftAt == null))
            .ToList();

        // Empty string explicitly tells the peer to clear the hash; Base64 sets the new SHA-256 hash.
        var hashB64 = deliveryAccessKeyHash is { Length: 32 }
            ? Convert.ToBase64String(deliveryAccessKeyHash)
            : string.Empty;

        var syncPath = $"/v1/s2s/groups/{groupId}/sync";
        var syncPayload = JsonSerializer.Serialize(
            new S2SGroupSyncRequest(
                GroupId: groupId,
                HomeServerDomain: ownDomain,
                EncryptedMetadataBase64: null,
                Members: memberDtos,
                Ops: Array.Empty<FederatedGroupOpDto>(),
                DeliveryAccessKeyHashBase64: hashB64),
            JsonOpts);

        var now = DateTimeOffset.UtcNow;
        var outboxAdded = false;

        foreach (var peerDomain in remotePeers)
        {
            var idempKey = $"grp-dkey:{groupId:N}:{now.ToUnixTimeMilliseconds()}:{peerDomain}";
            try
            {
                var res = await _httpClient.SendSignedAsync(
                    peerDomain,
                    HttpMethod.Post,
                    syncPath,
                    syncPayload,
                    idempotencyKey: idempKey,
                    ct: ct);

                if (res.IsSuccess)
                    continue;

                _logger.LogWarning(
                    "SEC-89: Failed propagating delivery key hash for group {GroupId} to {Peer} (HTTP {Status}: {Error}); enqueuing outbox retry.",
                    groupId, peerDomain, res.StatusCode, res.ErrorMessage);
                EnqueueOutbox(peerDomain, syncPath, syncPayload, idempKey, res.ErrorMessage ?? $"HTTP {res.StatusCode}", now);
                outboxAdded = true;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex,
                    "SEC-89: Exception propagating delivery key hash for group {GroupId} to {Peer}; enqueuing outbox retry.",
                    groupId, peerDomain);
                EnqueueOutbox(peerDomain, syncPath, syncPayload, idempKey, ex.Message, now);
                outboxAdded = true;
            }
        }

        if (outboxAdded)
        {
            await _db.SaveChangesAsync(ct);
        }
    }

    private void EnqueueOutbox(string peerDomain, string syncPath, string payloadJson, string idempKey, string lastError, DateTimeOffset now)
    {
        _db.FederatedOutbox.Add(new FederatedOutboxItem
        {
            Id = Guid.NewGuid(),
            IdempotencyKey = idempKey,
            TargetServerDomain = peerDomain,
            EndpointPath = syncPath,
            PayloadJson = payloadJson,
            AttemptCount = 1,
            NextAttemptAt = now.AddSeconds(5),
            Status = "pending",
            LastError = lastError,
            CreatedAt = now,
            ExpiresAt = now.AddDays(7),
        });
    }
}
