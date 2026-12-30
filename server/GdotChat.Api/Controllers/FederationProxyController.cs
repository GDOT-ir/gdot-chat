using GdotChat.Api.Security;
using System.Buffers;
using System.Globalization;
using System.Text.Json;
using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Domain.Enums;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Round 9: Authenticated client-to-home-server proxy endpoints (<c>/v1/federation/*</c>).
/// Phones NEVER connect directly to remote servers; all federated lookups, prekeys, and messages
/// traverse the user's home server over signed <c>/v1/s2s/*</c> calls.
/// </summary>
[Authorize(Policy = ScopePolicies.Users)]
[ApiController]
[Route("v1/federation")]
public sealed class FederationProxyController : ControllerBase
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly AppDbContext _db;
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly IFederationPeerRegistry _peerRegistry;
    private readonly IFederationHttpClient _httpClient;
    private readonly IFederationDevicePeerRateLimiter _devicePeerLimiter;
    private readonly ILogger<FederationProxyController> _logger;
    private readonly IRemoteDeviceListResolver? _remoteDeviceListResolver;
    private readonly IdentityClock _identityClock;

    public FederationProxyController(
        AppDbContext db,
        IOptionsMonitor<FederationOptions> options,
        IFederationPeerRegistry peerRegistry,
        IFederationHttpClient httpClient,
        IFederationDevicePeerRateLimiter devicePeerLimiter,
        ILogger<FederationProxyController> logger,
        IRemoteDeviceListResolver? remoteDeviceListResolver = null,
        IdentityClock? identityClock = null)
    {
        _db = db;
        _options = options;
        _peerRegistry = peerRegistry;
        _httpClient = httpClient;
        _devicePeerLimiter = devicePeerLimiter;
        _logger = logger;
        _remoteDeviceListResolver = remoteDeviceListResolver;
        _identityClock = identityClock ?? IdentityClock.System;
    }

    private ObjectResult BuildPeerRateLimitedResult(string targetDomain, FederationDevicePeerRateLimitResult decision)
    {
        Response.Headers.RetryAfter = decision.RetryAfterSeconds.ToString(CultureInfo.InvariantCulture);
        return StatusCode(StatusCodes.Status429TooManyRequests, new
        {
            error = "FEDERATION_PEER_RATE_LIMITED",
            peer = targetDomain,
            retryAfterSeconds = decision.RetryAfterSeconds,
        });
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "NonMember_AndMissingGroup_AreBlockedOnAllThree_WithZeroDbWritesOrS2SCalls", Reason = "Authenticated Users-scope federation status.")]
    [HttpGet("status")]
    public ActionResult<FederationStatusDto> GetStatus()
    {
        var opts = _options.CurrentValue;
        var domain = FederationDomain.TryNormalize(opts.ServerDomain, out var d) ? d : string.Empty;
        var peers = _peerRegistry.GetEnabledPeers()
            .Select(p => FederationDomain.TryNormalize(p.Domain, out var pd) ? pd : p.Domain)
            .OrderBy(p => p, StringComparer.Ordinal)
            .ToList();

        return Ok(new FederationStatusDto(opts.Enabled, domain, peers));
    }

    [RequireActiveDevice]
    [EnableRateLimiting("federation-lookup")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401")]
    [HttpGet("lookup")]
    public async Task<ActionResult<S2SUserLookupResponse>> LookupAsync(
        [FromQuery] string? handle,
        CancellationToken ct)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return NotFound(new { error = "FEDERATION_DISABLED" });

        if (string.IsNullOrWhiteSpace(handle))
            return BadRequest(new { error = "INVALID_HANDLE" });

        var atIdx = handle.IndexOf('@');
        if (atIdx <= 0 || atIdx == handle.Length - 1 || handle.IndexOf('@', atIdx + 1) >= 0)
            return BadRequest(new { error = "INVALID_HANDLE", message = "Handle must be in username@server-domain format." });

        var username = handle[..atIdx].Trim().ToLowerInvariant();
        var rawDomain = handle[(atIdx + 1)..];
        if (!FederationDomain.TryNormalize(rawDomain, out var targetDomain))
            return BadRequest(new { error = "INVALID_SERVER_DOMAIN" });

        var peer = _peerRegistry.GetEnabledPeer(targetDomain);
        if (peer is null)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "PEER_NOT_ALLOWED", domain = targetDomain });

        var limitDecision = _devicePeerLimiter.TryAcquire(User.GetDeviceId(), targetDomain, FederationRateLimitCategory.Lookup);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(targetDomain, limitDecision);

        var path = $"/v1/s2s/users/{Uri.EscapeDataString(username)}";
        var res = await _httpClient.SendSignedAsync(targetDomain, HttpMethod.Get, path, ct: ct);
        if (!res.IsSuccess)
            return StatusCode(res.StatusCode == 404 ? 404 : 502, new { error = "FEDERATED_LOOKUP_FAILED", detail = res.ErrorMessage });

        var payload = JsonSerializer.Deserialize<S2SUserLookupResponse>(res.ResponseBody, JsonOpts);
        if (payload is null)
            return StatusCode(502, new { error = "INVALID_PEER_RESPONSE" });

        // Pin-check remote KT public key against operator allow-list if configured.
        if (!string.IsNullOrWhiteSpace(peer.KtPublicKey) &&
            !string.Equals(peer.KtPublicKey.Trim(), payload.ServerInfo.KtPublicKey?.Trim(), StringComparison.Ordinal))
        {
            return StatusCode(502, new { error = "PEER_KT_KEY_MISMATCH" });
        }

        return Ok(payload);
    }

    [RequireActiveDevice]
    [EnableRateLimiting("federation-lookup")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401")]
    [HttpGet("prekeys")]
    public async Task<ActionResult<S2SPreKeyBundlesResponse>> GetPreKeysAsync(
        [FromQuery] string? serverDomain,
        [FromQuery] Guid userId,
        CancellationToken ct)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return NotFound(new { error = "FEDERATION_DISABLED" });

        if (!FederationDomain.TryNormalize(serverDomain, out var targetDomain))
            return BadRequest(new { error = "INVALID_SERVER_DOMAIN" });

        if (!_peerRegistry.IsPeerEnabled(targetDomain))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "PEER_NOT_ALLOWED", domain = targetDomain });

        var limitDecision = _devicePeerLimiter.TryAcquire(User.GetDeviceId(), targetDomain, FederationRateLimitCategory.Lookup);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(targetDomain, limitDecision);

        var path = $"/v1/s2s/users/{userId:D}/prekeys";
        var res = await _httpClient.SendSignedAsync(targetDomain, HttpMethod.Get, path, ct: ct);
        if (!res.IsSuccess)
            return StatusCode(res.StatusCode == 404 ? 404 : 502, new { error = "FEDERATED_PREKEY_FETCH_FAILED", detail = res.ErrorMessage });

        var payload = JsonSerializer.Deserialize<S2SPreKeyBundlesResponse>(res.ResponseBody, JsonOpts);
        if (payload is null)
            return StatusCode(502, new { error = "INVALID_PEER_RESPONSE" });

        return Ok(payload);
    }

    [Authorize(Policy = ScopePolicies.Messages)]
    [RequireActiveDevice]
    [EnableRateLimiting("federation-send")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.Enforced, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401")]
    [HttpPost("messages")]
    public async Task<ActionResult<FederatedSendMessageResponse>> SendMessageAsync(
        [FromBody] FederatedSendMessageRequest request,
        CancellationToken ct)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return NotFound(new { error = "FEDERATION_DISABLED" });

        if (!FederationDomain.TryNormalize(request.RecipientServerDomain, out var targetDomain))
            return BadRequest(new { error = "INVALID_SERVER_DOMAIN" });

        if (!_peerRegistry.IsPeerEnabled(targetDomain))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "PEER_NOT_ALLOWED", domain = targetDomain });

        if (!FederationDomain.TryNormalize(opts.ServerDomain, out var localDomain))
            return StatusCode(500, new { error = "SERVER_MISCONFIGURED" });

        // SEC-66: When a 1:1 federated send carries a GroupId (e.g. sender-key distribution),
        // require both active local membership (and local group existence) and an active
        // FederatedGroupRoute for targetDomain before consuming rate limits or enqueuing outbox work.
        if (request.GroupId is Guid groupId)
        {
            var groupExists = await _db.ChatGroups
                .AsNoTracking()
                .AnyAsync(g => g.Id == groupId, ct);
            var callerMember = groupExists
                ? await GroupService.FindCurrentMemberAsync(_db, groupId, User.GetUserId(), ct)
                : null;
            if (callerMember is null)
                return NotFound(new { error = "GROUP_NOT_FOUND" });

            var routeExists = await _db.FederatedGroupRoutes
                .AsNoTracking()
                .AnyAsync(r => r.GroupId == groupId && r.LeftAt == null &&
                    (r.RemoteServerDomain == targetDomain || r.HomeServerDomain == targetDomain), ct);
            if (!routeExists)
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "GROUP_ROUTE_NOT_AUTHORIZED" });
        }

        var limitDecision = _devicePeerLimiter.TryAcquire(User.GetDeviceId(), targetDomain, FederationRateLimitCategory.Send);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(targetDomain, limitDecision);

        var idempotencyKey = !string.IsNullOrWhiteSpace(request.ClientMessageId)
            ? request.ClientMessageId.Trim()
            : Guid.NewGuid().ToString("N");

        var s2sPayload = new S2SDeliverMessageRequest(
            IdempotencyKey: idempotencyKey,
            OriginServerDomain: localDomain,
            RecipientUserId: request.RecipientUserId,
            RecipientDeviceId: request.RecipientDeviceId,
            MessageType: request.MessageType,
            CiphertextBase64: request.CiphertextBase64,
            Sealed: request.Sealed,
            DeliveryAccessKeyBase64: request.DeliveryAccessKeyBase64,
            GroupId: request.GroupId);

        var payloadJson = JsonSerializer.Serialize(s2sPayload, JsonOpts);
        var now = DateTimeOffset.UtcNow;

        var outboxItem = new FederatedOutboxItem
        {
            Id = Guid.NewGuid(),
            IdempotencyKey = idempotencyKey,
            TargetServerDomain = targetDomain,
            EndpointPath = "/v1/s2s/messages",
            PayloadJson = payloadJson,
            AttemptCount = 0,
            NextAttemptAt = now,
            Status = "pending",
            CreatedAt = now,
            ExpiresAt = now.AddHours(Math.Max(1, opts.OutboxTtlHours)),
        };

        _db.FederatedOutbox.Add(outboxItem);
        await _db.SaveChangesAsync(ct);

        // Attempt immediate S2S delivery; fall back to durable outbox retry on transient failure.
        var res = await _httpClient.SendSignedAsync(
            targetDomain,
            HttpMethod.Post,
            outboxItem.EndpointPath,
            outboxItem.PayloadJson,
            outboxItem.IdempotencyKey,
            ct);

        outboxItem.AttemptCount++;
        Guid? remoteEnvelopeId = null;

        if (res.IsSuccess)
        {
            outboxItem.Status = "delivered";
            outboxItem.CompletedAt = DateTimeOffset.UtcNow;
            outboxItem.LastError = null;
            try
            {
                var delivered = JsonSerializer.Deserialize<S2SDeliverMessageResponse>(res.ResponseBody, JsonOpts);
                remoteEnvelopeId = delivered?.EnvelopeId;
            }
            catch (JsonException) { }
        }
        else
        {
            var nonRetryable = res.StatusCode is 400 or 401 or 403 or 404 or 422;
            outboxItem.LastError = res.ErrorMessage ?? $"HTTP {res.StatusCode}";
            outboxItem.Status = nonRetryable ? "dead_letter" : "pending";
            if (nonRetryable) outboxItem.CompletedAt = DateTimeOffset.UtcNow;
            if (!nonRetryable)
                outboxItem.NextAttemptAt = now.AddSeconds(5);
        }

        await _db.SaveChangesAsync(ct);

        var response = new FederatedSendMessageResponse(
            OutboxId: outboxItem.Id,
            IdempotencyKey: outboxItem.IdempotencyKey,
            Status: outboxItem.Status,
            RemoteEnvelopeId: remoteEnvelopeId);

        return outboxItem.Status == "delivered"
            ? Ok(response)
            : Accepted(response);
    }

    // --- Round 9 Phase 9b: Cross-Server Encrypted Media Proxy ---

    /// <summary>
    /// Proxies an encrypted attachment download from an allow-listed remote peer server using
    /// the capability token carried inside the E2EE message (<c>X-Gdot-Download-Token</c>).
    /// The client never connects directly to the remote server.
    /// </summary>
    [Authorize(Policy = ScopePolicies.Attachments)]
    [RequireActiveDevice]
    [EnableRateLimiting("federation-media")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "ProfilePhoto_FederatedS2S_RequiresValidTokenAndStreamsBytes")]
    [HttpGet("profile-photos/{serverDomain}/{blobId:guid}")]
    public async Task<IActionResult> DownloadProfilePhotoAsync(
        string serverDomain,
        Guid blobId,
        [FromServices] IOptions<ProfilePhotoOptions> profilePhotoOptions,
        CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "FEDERATION_DISABLED" });

        if (!FederationDomain.TryNormalize(serverDomain, out var targetDomain))
            return BadRequest(new { error = "INVALID_SERVER_DOMAIN" });

        var token = Request.Headers[FederationAttachmentToken.HeaderName].FirstOrDefault();
        if (string.IsNullOrWhiteSpace(token))
            return BadRequest(new { error = "MISSING_DOWNLOAD_TOKEN" });

        var limitDecision = _devicePeerLimiter.TryAcquire(User.GetDeviceId(), targetDomain, FederationRateLimitCategory.Media);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(targetDomain, limitDecision);

        var path = $"/v1/s2s/profile-photos/{blobId}";
        await using var res = await _httpClient.SendSignedStreamAsync(
            targetDomain,
            HttpMethod.Get,
            path,
            extraHeaders: new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                [FederationAttachmentToken.HeaderName] = token.Trim(),
            },
            maxBytes: profilePhotoOptions.Value.MaxBlobBytes > 0 ? profilePhotoOptions.Value.MaxBlobBytes : ProfilePhotoOptions.DefaultMaxBlobBytes,
            ct: ct);

        if (!res.IsSuccess || res.Body is null)
            return StatusCode(res.StatusCode, new { error = res.ErrorMessage ?? "S2S_PROFILE_PHOTO_PROXY_FAILED" });

        Response.StatusCode = StatusCodes.Status200OK;
        Response.ContentType = res.ContentType ?? "application/octet-stream";
        if (res.ContentLength is long cl)
            Response.ContentLength = cl;

        try
        {
            await res.Body.CopyToAsync(Response.Body, ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return new EmptyResult();
        }
        return new EmptyResult();
    }

    [Authorize(Policy = ScopePolicies.Messages)]
    [RequireActiveDevice]
    [EnableRateLimiting("federation-media")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "ProxyAttachment_ForwardsCapabilityTokenAndStreamsFromPeer")]
    [HttpGet("attachments/{serverDomain}/{attachmentId:guid}")]
    public async Task<IActionResult> DownloadAttachmentAsync(
        string serverDomain,
        Guid attachmentId,
        [FromQuery] int? chunk = null,
        CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "FEDERATION_DISABLED" });

        if (!FederationDomain.TryNormalize(serverDomain, out var targetDomain))
            return BadRequest(new { error = "INVALID_SERVER_DOMAIN" });

        var token = Request.Headers[FederationAttachmentToken.HeaderName].FirstOrDefault();
        if (string.IsNullOrWhiteSpace(token))
            return BadRequest(new { error = "MISSING_DOWNLOAD_TOKEN" });

        var limitDecision = _devicePeerLimiter.TryAcquire(User.GetDeviceId(), targetDomain, FederationRateLimitCategory.Media);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(targetDomain, limitDecision);

        var path = chunk is int idx
            ? $"/v1/s2s/attachments/{attachmentId}?chunk={idx}"
            : $"/v1/s2s/attachments/{attachmentId}";

        var maxProxyBytes = opts.EffectiveMaxAttachmentProxyBytes;
        await using var res = await _httpClient.SendSignedStreamAsync(
            targetDomain,
            HttpMethod.Get,
            path,
            extraHeaders: new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                [FederationAttachmentToken.HeaderName] = token.Trim(),
            },
            maxBytes: maxProxyBytes,
            ct: ct);

        if (!res.IsSuccess || res.Body is null)
            return StatusCode(res.StatusCode, new { error = res.ErrorMessage ?? "S2S_ATTACHMENT_PROXY_FAILED" });

        if (res.Headers is not null)
        {
            foreach (var (k, v) in res.Headers)
                Response.Headers[k] = v;
        }

        Response.StatusCode = StatusCodes.Status200OK;
        Response.ContentType = res.ContentType ?? "application/octet-stream";
        if (res.ContentLength is { } contentLength && contentLength >= 0 && contentLength <= maxProxyBytes)
            Response.ContentLength = contentLength;

        const int chunkSize = 64 * 1024;
        var buffer = ArrayPool<byte>.Shared.Rent(chunkSize);
        try
        {
            int read;
            while ((read = await res.Body.ReadAsync(buffer.AsMemory(0, chunkSize), ct)) > 0)
            {
                await Response.Body.WriteAsync(buffer.AsMemory(0, read), ct);
            }
        }
        catch (S2SPayloadTooLargeException ex)
        {
            _logger.LogWarning(
                "Federated attachment stream from {Peer} exceeded max proxy limit ({MaxBytes} bytes) mid-stream; aborting response",
                targetDomain,
                ex.MaxBytes);

            if (!Response.HasStarted)
            {
                Response.ContentLength = null;
                return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = ex.Message });
            }

            HttpContext.Abort();
            return new EmptyResult();
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return new EmptyResult();
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }

        return new EmptyResult();
    }

    // --- Round 9 Phase 9b: Home-Server Anchored Federated Groups ---

    /// <summary>
    /// Registers or updates a Home-Server Anchored federated group on the local home server and
    /// syncs routes, metadata, and signed membership ops to every participating allow-listed peer server.
    /// </summary>
    [Authorize(Policy = ScopePolicies.Messages)]
    [RequireActiveDevice]
    [EnableRateLimiting("federation-send")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.Enforced, HomeServerBinding = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec73_RoguePeer_ForgedGroupMembershipSignatureRejected_FederationProxy")]
    [HttpPost("groups")]
    public async Task<ActionResult<FederatedGroupSyncResponse>> SyncGroupAsync(
        [FromBody] FederatedGroupSyncRequest request,
        CancellationToken ct)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "FEDERATION_DISABLED" });

        if (!FederationDomain.TryNormalize(opts.ServerDomain, out var ownDomain))
            return StatusCode(StatusCodes.Status500InternalServerError, new { error = "INVALID_OWN_DOMAIN" });

        if (request.GroupId == Guid.Empty)
            return BadRequest(new { error = "INVALID_GROUP_ID" });

        if (request.Members is null || request.Members.Count == 0)
            return BadRequest(new { error = "MEMBERS_REQUIRED" });

        // SEC-78: early shared inbound count check.
        var capCheck = FederationInboundCaps.CheckSyncCaps(request.Members, request.Ops);
        if (!capCheck.Ok)
            return BadRequest(new { error = capCheck.ErrorCode, message = capCheck.Message });

        // SEC-71: reject any non-null/non-empty group metadata on federated proxy sync.
        if (!GroupMetadataGuard.IsEmpty(request.EncryptedMetadataBase64))
            return BadRequest(new { error = GroupMetadataGuard.ErrorCode, message = GroupMetadataGuard.ErrorMessage });

        // Pre-validate member domains and reject duplicate (userId, serverDomain) entries.
        var prevalidatedRemotePeers = new HashSet<string>(StringComparer.Ordinal);
        var seenMembers = new HashSet<(Guid UserId, string Domain)>();
        var callerListedAsActiveAdmin = false;
        var callerUserId = User.GetUserId();

        foreach (var member in request.Members)
        {
            if (!FederationDomain.TryNormalize(member.ServerDomain, out var memberDomain))
                return BadRequest(new { error = $"INVALID_MEMBER_DOMAIN:{member.ServerDomain}" });

            if (!seenMembers.Add((member.UserId, memberDomain)))
                return BadRequest(new { error = "DUPLICATE_MEMBER_ROUTE" });

            if (!string.Equals(memberDomain, ownDomain, StringComparison.Ordinal))
            {
                prevalidatedRemotePeers.Add(memberDomain);
            }
            else if (member.UserId == callerUserId &&
                     member.Active &&
                     string.Equals(member.Role, "admin", StringComparison.OrdinalIgnoreCase))
            {
                callerListedAsActiveAdmin = true;
            }
        }

        // SEC-54: Authorize BEFORE rate-limit consumption, DB mutations, or S2S fan-out.
        var group = await _db.ChatGroups.FirstOrDefaultAsync(g => g.Id == request.GroupId, ct);
        var existingRoutes = await _db.FederatedGroupRoutes
            .Where(r => r.GroupId == request.GroupId)
            .ToListAsync(ct);

        if (existingRoutes.Any(r => !string.Equals(r.HomeServerDomain, ownDomain, StringComparison.Ordinal)))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "ONLY_HOME_SERVER_MAY_SYNC_GROUP" });

        var isExistingGroup = group is not null || existingRoutes.Count > 0;
        if (isExistingGroup)
        {
            if (group is null)
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "NOT_A_MEMBER" });

            var callerMember = await GroupService.FindCurrentMemberAsync(_db, request.GroupId, callerUserId, ct);
            if (callerMember is null)
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "NOT_A_MEMBER" });

            if (callerMember.Role != GroupMemberRole.Admin)
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "ONLY_ADMINS_CAN_SYNC_GROUP" });
        }
        else if (!callerListedAsActiveAdmin)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "CALLER_MUST_BE_ACTIVE_ADMIN" });
        }

        // PERF-13: batch the per-local-member lookups (previously 2 queries per local member).
        // Domains were already normalized and validated above.
        var localCandidateIds = request.Members
            .Where(mm => FederationDomain.TryNormalize(mm.ServerDomain, out var md) && string.Equals(md, ownDomain, StringComparison.Ordinal))
            .Select(mm => mm.UserId)
            .Distinct()
            .ToList();
        var localUserIds = localCandidateIds.Count == 0
            ? new HashSet<Guid>()
            : (await _db.Users.AsNoTracking()
                .Where(u => localCandidateIds.Contains(u.Id) && !u.IsDeleted)
                .Select(u => u.Id)
                .ToListAsync(ct)).ToHashSet();
        var localGroupMembers = localUserIds.Count == 0
            ? new Dictionary<Guid, GroupMember>()
            : (await _db.GroupMembers
                .Where(m => m.GroupId == request.GroupId && localCandidateIds.Contains(m.UserId))
                .ToListAsync(ct))
                .GroupBy(m => m.UserId)
                .ToDictionary(g => g.Key, g => g.First());

        // SEC-54: On an existing group, local membership and role changes MUST go through the signed
        // membership-op flow on GroupsController (GroupMembershipAuthority). Proxy sync may only
        // broadcast the authoritative local member state, metadata, remote routes, and ops.
        if (isExistingGroup)
        {
            foreach (var member in request.Members)
            {
                if (!FederationDomain.TryNormalize(member.ServerDomain, out var memberDomain) ||
                    !string.Equals(memberDomain, ownDomain, StringComparison.Ordinal) ||
                    !localUserIds.Contains(member.UserId))
                {
                    continue;
                }

                var roleEnum = string.Equals(member.Role, "admin", StringComparison.OrdinalIgnoreCase)
                    ? GroupMemberRole.Admin
                    : GroupMemberRole.Member;
                localGroupMembers.TryGetValue(member.UserId, out var gm);
                if (gm is null || gm.Role != roleEnum || (gm.LeftAt == null) != member.Active)
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "MEMBERSHIP_OP_REQUIRED" });
            }
        }

        if (prevalidatedRemotePeers.Count > 0)
        {
            var limitDecision = _devicePeerLimiter.TryAcquireAll(
                User.GetDeviceId(),
                prevalidatedRemotePeers,
                FederationRateLimitCategory.Send,
                out var limitedPeer);
            if (!limitDecision.Allowed)
                return BuildPeerRateLimitedResult(limitedPeer!, limitDecision);
        }

        var now = DateTimeOffset.UtcNow;

        var incomingOps = request.Ops ?? Array.Empty<FederatedGroupOpDto>();
        FederatedGroupSyncVerifyResult? verify = null;
        if (incomingOps.Count > 0)
        {
            // SEC-73: Verify ops cryptographically BEFORE any DB writes or peer fan-out.
            verify = await FederatedGroupSyncVerifier.VerifyOpsAsync(
                _db,
                request.GroupId,
                ownDomain,
                ownDomain,
                incomingOps,
                _remoteDeviceListResolver,
                _identityClock,
                requireGenesisForNewGroup: false,
                ct,
                allowPendingRemoteMemberMikOnHomeCreate: !isExistingGroup);

            if (!verify.Ok)
                return StatusCode(verify.StatusCode, new { error = verify.ErrorCode, message = verify.Detail });
        }

        await using var tx = _db.Database.IsRelational()
            ? await _db.Database.BeginTransactionAsync(ct)
            : null;

        // 1. Ensure local ChatGroup exists
        if (group is null)
        {
            group = new ChatGroup
            {
                Id = request.GroupId,
                EncryptedMetadata = null,
                CreatedByUserId = callerUserId,
                CreatedAt = now,
                LastActivityAt = now,
            };
            _db.ChatGroups.Add(group);
        }

        var normalizedMembers = new List<FederatedGroupMemberRouteDto>();
        var remotePeers = new HashSet<string>(StringComparer.Ordinal);

        if (verify is not null && verify.State.Epoch > 0)
        {
            // SEC-72: When signed ops are present, derive routes and local GroupMembers strictly from verified chain state.
            foreach (var opRec in verify.NewOps)
                _db.GroupMembershipOps.Add(opRec);

            FederatedGroupSyncVerifier.SyncRoutesFromChain(
                _db, request.GroupId, ownDomain, verify.State, existingRoutes, now);
            await FederatedGroupSyncVerifier.SyncLocalMembersFromChainAsync(
                _db, request.GroupId, ownDomain, verify.State, now, ct);

            // SEC-89: clear DeliveryAccessKeyHash on the home server when a Remove or Leave op commits via proxy sync.
            var hasRemoveOrLeave = verify.NewOps.Any(o =>
            {
                try
                {
                    var dec = GroupMembershipCodec.Decode(o.Body);
                    return dec.Op == GroupMembershipCodec.Op.Remove || dec.Op == GroupMembershipCodec.Op.Leave;
                }
                catch { return false; }
            });
            if (hasRemoveOrLeave)
            {
                var homeGroupRow = await _db.ChatGroups.FirstOrDefaultAsync(g => g.Id == request.GroupId, ct);
                if (homeGroupRow is not null)
                    homeGroupRow.DeliveryAccessKeyHash = null;
            }

            foreach (var m in verify.State.Members)
            {
                if (m.ServerDomain is null || !FederationDomain.TryNormalize(m.ServerDomain, out var mDomain))
                    continue;
                var roleStr = m.Role == GroupMembershipCodec.Role.Admin ? "admin" : "member";
                normalizedMembers.Add(new FederatedGroupMemberRouteDto(m.UserId, mDomain, roleStr, m.Active));
                if (!string.Equals(mDomain, ownDomain, StringComparison.Ordinal))
                    remotePeers.Add(mDomain);
            }
        }
        else
        {
            // No ops supplied (bootstrap/metadata sync): keep existing SEC-54 behavior; never overwrite HomeServerDomain.
            // PERF-38: Prefer active/latest row and track newly added routes so duplicate entries upsert in-memory.
            var routesByMember = new Dictionary<(Guid UserId, string Domain), FederatedGroupRoute>();
            foreach (var r in existingRoutes.OrderByDescending(x => x.LeftAt == null).ThenByDescending(x => x.JoinedAt).ThenByDescending(x => x.Id))
                routesByMember.TryAdd((r.RemoteUserId, r.RemoteServerDomain), r);
            var addedLocalUsers = new HashSet<Guid>();

            foreach (var member in request.Members)
            {
                if (!FederationDomain.TryNormalize(member.ServerDomain, out var memberDomain))
                    return BadRequest(new { error = $"INVALID_MEMBER_DOMAIN:{member.ServerDomain}" });

                var role = string.Equals(member.Role, "admin", StringComparison.OrdinalIgnoreCase) ? "admin" : "member";
                normalizedMembers.Add(new FederatedGroupMemberRouteDto(member.UserId, memberDomain, role, member.Active));

                routesByMember.TryGetValue((member.UserId, memberDomain), out var existing);
                if (isExistingGroup)
                {
                    // SEC-97: Without signed membership ops, existing groups must never mutate remote routes
                    // (no adds, no reactivations, no deactivations, no role promotions/demotions).
                    if (existing is null ||
                        !string.Equals(existing.Role, role, StringComparison.OrdinalIgnoreCase) ||
                        (existing.LeftAt == null) != member.Active)
                    {
                        if (tx is not null)
                            await tx.RollbackAsync(CancellationToken.None);
                        return StatusCode(StatusCodes.Status403Forbidden, new { error = "MEMBERSHIP_OP_REQUIRED" });
                    }
                }
                else if (existing is null)
                {
                    var created = new FederatedGroupRoute
                    {
                        Id = Guid.NewGuid(),
                        GroupId = request.GroupId,
                        HomeServerDomain = ownDomain,
                        RemoteUserId = member.UserId,
                        RemoteServerDomain = memberDomain,
                        Role = role,
                        JoinedAt = now,
                        LeftAt = member.Active ? null : now,
                    };
                    _db.FederatedGroupRoutes.Add(created);
                    routesByMember[(member.UserId, memberDomain)] = created;
                }
                else
                {
                    existing.Role = role;
                    existing.LeftAt = member.Active ? null : (existing.LeftAt ?? now);
                }

                if (string.Equals(memberDomain, ownDomain, StringComparison.Ordinal))
                {
                    if (!isExistingGroup && localUserIds.Contains(member.UserId) && addedLocalUsers.Add(member.UserId))
                    {
                        var roleEnum = role == "admin" ? GroupMemberRole.Admin : GroupMemberRole.Member;
                        _db.GroupMembers.Add(new GroupMember
                        {
                            GroupId = request.GroupId,
                            UserId = member.UserId,
                            Role = roleEnum,
                            JoinedAt = now,
                            LeftAt = member.Active ? null : now,
                        });
                    }
                }
                else
                {
                    remotePeers.Add(memberDomain);
                }
            }
        }

        try
        {
            await _db.SaveChangesAsync(ct);
            if (tx is not null)
                await tx.CommitAsync(ct);
        }
        catch (DbUpdateException ex) when (!isExistingGroup)
        {
            if (tx is not null)
                await tx.RollbackAsync(CancellationToken.None);
            _db.ChangeTracker.Clear();
            if (await _db.ChatGroups.AsNoTracking().AnyAsync(g => g.Id == request.GroupId, ct) ||
                await _db.FederatedGroupRoutes.AsNoTracking().AnyAsync(r => r.GroupId == request.GroupId, ct))
            {
                return Conflict(new { error = "GROUP_ALREADY_EXISTS" });
            }
            if (PostgresUniqueViolation.IsUniqueViolation(ex))
                return Conflict(new { error = GroupSyncConflictException.DefaultCode });
            throw;
        }
        catch (DbUpdateException ex) when (PostgresUniqueViolation.IsUniqueViolation(ex))
        {
            if (tx is not null)
                await tx.RollbackAsync(CancellationToken.None);
            _db.ChangeTracker.Clear();
            return Conflict(new { error = GroupSyncConflictException.DefaultCode });
        }

        // 3. Push sync to each distinct remote peer server (O(servers))
        // SEC-89: carry the home server's authoritative DeliveryAccessKeyHash from DB (never from client payload).
        var homeHash = await _db.ChatGroups
            .AsNoTracking()
            .Where(g => g.Id == request.GroupId)
            .Select(g => g.DeliveryAccessKeyHash)
            .FirstOrDefaultAsync(ct);
        var homeHashB64 = homeHash is { Length: 32 } ? Convert.ToBase64String(homeHash) : string.Empty;

        var syncPayload = JsonSerializer.Serialize(
            new S2SGroupSyncRequest(
                GroupId: request.GroupId,
                HomeServerDomain: ownDomain,
                EncryptedMetadataBase64: null,
                Members: normalizedMembers,
                Ops: request.Ops ?? Array.Empty<FederatedGroupOpDto>(),
                DeliveryAccessKeyHashBase64: homeHashB64),
            JsonOpts);

        var peerResults = new List<FederatedGroupPeerSyncStatusDto>(remotePeers.Count);
        foreach (var peerDomain in remotePeers)
        {
            var res = await _httpClient.SendSignedAsync(
                peerDomain,
                HttpMethod.Post,
                $"/v1/s2s/groups/{request.GroupId}/sync",
                syncPayload,
                idempotencyKey: $"grp-sync:{request.GroupId:N}:{now.ToUnixTimeMilliseconds()}",
                ct: ct);

            peerResults.Add(new FederatedGroupPeerSyncStatusDto(
                peerDomain,
                res.IsSuccess,
                res.IsSuccess ? null : (res.ErrorMessage ?? $"HTTP {res.StatusCode}")));
        }

        return Ok(new FederatedGroupSyncResponse(request.GroupId, ownDomain, peerResults));
    }

    /// <summary>
    /// Proxies signed group membership ops from the group's home server (or serves locally if
    /// this server is the group's home server).
    /// </summary>
    [RequireActiveDevice]
    [EnableRateLimiting("federation-lookup")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.Enforced, HomeServerBinding = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec77_FederationProxy_GetGroupOpsIgnoresMismatchedHomeServerDomain")]
    [HttpGet("groups/{groupId:guid}/ops")]
    public async Task<ActionResult<S2SGroupOpsResponse>> GetGroupOpsAsync(
        Guid groupId,
        [FromQuery] int afterEpoch = 0,
        [FromQuery] int? limit = null,
        CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "FEDERATION_DISABLED" });

        if (!FederationDomain.TryNormalize(opts.ServerDomain, out var ownDomain))
            return StatusCode(StatusCodes.Status500InternalServerError, new { error = "INVALID_OWN_DOMAIN" });

        // SEC-53: Require active local membership before serving locally or proxying to the home server.
        // Returns 403 NOT_A_MEMBER for both non-members and missing groups to avoid leaking group existence.
        var callerMember = await GroupService.FindCurrentMemberAsync(_db, groupId, User.GetUserId(), ct);
        if (callerMember is null)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "NOT_A_MEMBER" });

        // SEC-77 (Option 3): Bind exclusively to the stored HomeServerDomain (client query param removed).
        var storedHomeRaw = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .Where(r => r.GroupId == groupId)
            .Select(r => r.HomeServerDomain)
            .FirstOrDefaultAsync(ct);

        string targetDomain;
        if (string.IsNullOrWhiteSpace(storedHomeRaw))
        {
            targetDomain = ownDomain;
        }
        else if (!FederationDomain.TryNormalize(storedHomeRaw, out targetDomain))
        {
            return StatusCode(StatusCodes.Status500InternalServerError, new { error = "INVALID_STORED_HOME_DOMAIN" });
        }

        var safeAfter = Math.Max(0, afterEpoch);
        var clampedLimit = GroupMembershipAuthority.ClampOpsLimit(limit);

        if (string.Equals(targetDomain, ownDomain, StringComparison.Ordinal))
        {
            var routes = await _db.FederatedGroupRoutes
                .AsNoTracking()
                .Where(r => r.GroupId == groupId)
                .OrderBy(r => r.LeftAt != null)
                .ThenBy(r => r.RemoteUserId)
                .Take(GroupService.DefaultMaxMembers)
                .ToListAsync(ct);

            var page = await new GroupMembershipAuthority(_db, IdentityClock.System)
                .ListPageAsync(groupId, safeAfter, clampedLimit, null, ct);

            Response.Headers["X-Has-More"] = page.HasMore ? "true" : "false";
            if (page.NextAfterEpoch is int next)
                Response.Headers["X-Next-After-Epoch"] = next.ToString(CultureInfo.InvariantCulture);

            return Ok(new S2SGroupOpsResponse(
                groupId,
                ownDomain,
                routes.Select(r => new FederatedGroupMemberRouteDto(r.RemoteUserId, r.RemoteServerDomain, r.Role, r.LeftAt == null)).ToList(),
                page.Items.Select(o => new FederatedGroupOpDto(
                    o.Epoch,
                    Convert.ToBase64String(o.Body),
                    Convert.ToBase64String(o.Signature),
                    o.SignerUserId,
                    o.SignerDeviceId,
                    o.CreatedAt)).ToList(),
                page.HasMore,
                page.NextAfterEpoch));
        }

        var limitDecision = _devicePeerLimiter.TryAcquire(User.GetDeviceId(), targetDomain, FederationRateLimitCategory.Lookup);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(targetDomain, limitDecision);

        var res = await _httpClient.SendSignedAsync(
            targetDomain,
            HttpMethod.Get,
            $"/v1/s2s/groups/{groupId}/ops?afterEpoch={safeAfter}&limit={clampedLimit}",
            ct: ct);

        if (!res.IsSuccess)
            return StatusCode(res.StatusCode, new { error = res.ErrorMessage ?? "S2S_GROUP_OPS_FAILED" });

        var dto = JsonSerializer.Deserialize<S2SGroupOpsResponse>(res.ResponseBody, JsonOpts);
        if (dto is null ||
            dto.GroupId != groupId ||
            !FederationDomain.TryNormalize(dto.HomeServerDomain, out var respHome) ||
            !string.Equals(respHome, targetDomain, StringComparison.Ordinal))
        {
            return StatusCode(StatusCodes.Status502BadGateway, new { error = "INVALID_PEER_RESPONSE" });
        }

        Response.Headers["X-Has-More"] = dto.HasMore ? "true" : "false";
        if (dto.NextAfterEpoch is int proxyNext)
            Response.Headers["X-Next-After-Epoch"] = proxyNext.ToString(CultureInfo.InvariantCulture);

        return Ok(dto);
    }

    /// <summary>
    /// Delivers encrypted group envelopes / Sender Key Distribution Messages across remote peer
    /// servers using <c>O(servers)</c> batched fan-out backed by the durable <c>federated_outbox</c>.
    /// </summary>
    [Authorize(Policy = ScopePolicies.Messages)]
    [RequireActiveDevice]
    [EnableRateLimiting("federation-send")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec74_FederationProxy_SendGroupMessagesRejectsUnroutedTargetDomain")]
    [HttpPost("groups/{groupId:guid}/messages")]
    public async Task<ActionResult<FederatedGroupSendResponse>> SendGroupMessagesAsync(
        Guid groupId,
        [FromBody] FederatedGroupSendRequest request,
        CancellationToken ct)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "FEDERATION_DISABLED" });

        if (!FederationDomain.TryNormalize(opts.ServerDomain, out var ownDomain))
            return StatusCode(StatusCodes.Status500InternalServerError, new { error = "INVALID_OWN_DOMAIN" });

        if (request.Envelopes is null || request.Envelopes.Count == 0)
            return BadRequest(new { error = "EMPTY_ENVELOPES" });

        var msgCap = FederationInboundCaps.CheckMessageCaps(request.Envelopes);
        if (!msgCap.Ok)
            return BadRequest(new { error = msgCap.ErrorCode, message = msgCap.Message });

        // SEC-55: Require active group membership before rate-limit consumption, outbox writes, or S2S dispatch.
        // Returns 403 NOT_A_MEMBER for both non-members and missing groups to avoid leaking group existence.
        var callerMember = await GroupService.FindCurrentMemberAsync(_db, groupId, User.GetUserId(), ct);
        if (callerMember is null)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "NOT_A_MEMBER" });

        // Group envelopes by normalized target server domain (O(servers) fan-out)
        var grouped = new Dictionary<string, List<FederatedGroupMessageEnvelopeDto>>(StringComparer.Ordinal);
        foreach (var env in request.Envelopes)
        {
            if (!FederationDomain.TryNormalize(env.RecipientServerDomain, out var targetDomain))
                return BadRequest(new { error = $"INVALID_SERVER_DOMAIN:{env.RecipientServerDomain}" });

            if (string.Equals(targetDomain, ownDomain, StringComparison.Ordinal))
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "SELF_SERVER_DOMAIN_NOT_ALLOWED" });

            if (!grouped.TryGetValue(targetDomain, out var list))
            {
                list = new List<FederatedGroupMessageEnvelopeDto>();
                grouped[targetDomain] = list;
            }
            list.Add(env);
        }

        // SEC-74 (Option 2): Reject the whole batch with 403 before consuming rate limits or writing
        // outbox rows if ANY target domain or (RecipientUserId, targetDomain) lacks an active route.
        var activeRoutes = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .Where(r => r.GroupId == groupId && r.LeftAt == null)
            .Select(r => new { r.RemoteUserId, r.RemoteServerDomain, r.HomeServerDomain })
            .ToListAsync(ct);

        var allowedDomains = new HashSet<string>(StringComparer.Ordinal);
        var activeUserRoutes = new HashSet<(Guid UserId, string Domain)>();
        foreach (var r in activeRoutes)
        {
            if (FederationDomain.TryNormalize(r.RemoteServerDomain, out var remDom) &&
                !string.Equals(remDom, ownDomain, StringComparison.Ordinal))
            {
                allowedDomains.Add(remDom);
                activeUserRoutes.Add((r.RemoteUserId, remDom));
            }
            if (FederationDomain.TryNormalize(r.HomeServerDomain, out var homeDom) &&
                !string.Equals(homeDom, ownDomain, StringComparison.Ordinal))
            {
                allowedDomains.Add(homeDom);
            }
        }

        foreach (var (targetDomain, batch) in grouped)
        {
            if (!allowedDomains.Contains(targetDomain))
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "GROUP_ROUTE_NOT_AUTHORIZED" });
            foreach (var env in batch)
            {
                if (!activeUserRoutes.Contains((env.RecipientUserId, targetDomain)))
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "GROUP_ROUTE_NOT_AUTHORIZED" });
            }
        }

        var limitDecision = _devicePeerLimiter.TryAcquireAll(
            User.GetDeviceId(),
            grouped.Keys,
            FederationRateLimitCategory.Send,
            out var limitedPeer);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(limitedPeer!, limitDecision);

        var now = DateTimeOffset.UtcNow;
        var prepared = new List<(string TargetDomain, FederatedOutboxItem OutboxItem, int EnvelopeCount)>(grouped.Count);

        foreach (var (targetDomain, batch) in grouped)
        {
            var batchKey = $"grp:{groupId:N}:{Guid.NewGuid():N}";
            var items = batch.Select((e, i) => new S2SGroupMessageItemDto(
                IdempotencyKey: string.IsNullOrWhiteSpace(e.ClientMessageId)
                    ? $"{batchKey}:{i}"
                    : $"{e.ClientMessageId.Trim()}:{e.RecipientDeviceId:N}",
                RecipientUserId: e.RecipientUserId,
                RecipientDeviceId: e.RecipientDeviceId,
                MessageType: e.MessageType,
                CiphertextBase64: e.CiphertextBase64,
                Sealed: e.Sealed,
                DeliveryAccessKeyBase64: e.DeliveryAccessKeyBase64)).ToList();

            var s2sPayload = JsonSerializer.Serialize(
                new S2SGroupMessagesRequest(ownDomain, items),
                JsonOpts);

            var outboxItem = new FederatedOutboxItem
            {
                Id = Guid.NewGuid(),
                IdempotencyKey = batchKey,
                TargetServerDomain = targetDomain,
                EndpointPath = $"/v1/s2s/groups/{groupId}/messages",
                PayloadJson = s2sPayload,
                AttemptCount = 0,
                NextAttemptAt = now,
                Status = "pending",
                CreatedAt = now,
                ExpiresAt = now.AddHours(Math.Max(1, opts.OutboxTtlHours)),
            };

            prepared.Add((targetDomain, outboxItem, items.Count));
        }

        // PERF-40: Persist all outbox rows once before dispatching, then persist all statuses once after.
        _db.FederatedOutbox.AddRange(prepared.Select(p => p.OutboxItem));
        await _db.SaveChangesAsync(ct);

        var deliveries = new List<FederatedGroupServerDeliveryResult>(prepared.Count);
        foreach (var (targetDomain, outboxItem, envelopeCount) in prepared)
        {
            var res = await _httpClient.SendSignedAsync(
                targetDomain,
                HttpMethod.Post,
                outboxItem.EndpointPath,
                outboxItem.PayloadJson,
                outboxItem.IdempotencyKey,
                ct);

            outboxItem.AttemptCount++;
            if (res.IsSuccess)
            {
                outboxItem.Status = "delivered";
                outboxItem.CompletedAt = DateTimeOffset.UtcNow;
                outboxItem.LastError = null;
            }
            else if (GroupNotSyncedRetryPolicy.IsExactGroupNotSynced(res.StatusCode, res.ResponseBody))
            {
                // SEC-90 Option B: keep pending with backoff so FederatedOutboxWorker re-syncs and retries.
                var exhausted = outboxItem.ExpiresAt <= now || outboxItem.AttemptCount >= Math.Max(1, opts.OutboxMaxAttempts);
                outboxItem.LastError = GroupNotSyncedRetryPolicy.ErrorCode;
                outboxItem.Status = exhausted ? "dead_letter" : "pending";
                if (exhausted)
                    outboxItem.CompletedAt = DateTimeOffset.UtcNow;
                else
                    outboxItem.NextAttemptAt = now.Add(GroupNotSyncedRetryPolicy.ComputeBackoff(outboxItem.AttemptCount));
            }
            else if (res.StatusCode == StatusCodes.Status409Conflict)
            {
                // GAP 2: HTTP 409 conflict from a peer is retryable ONCE (handles transient concurrent group sync races).
                var canRetryOnce = outboxItem.AttemptCount <= 1
                    && outboxItem.ExpiresAt > now
                    && outboxItem.AttemptCount < Math.Max(1, opts.OutboxMaxAttempts);
                outboxItem.LastError = res.ErrorMessage ?? "HTTP 409";
                outboxItem.Status = canRetryOnce ? "pending" : "dead_letter";
                if (canRetryOnce)
                    outboxItem.NextAttemptAt = now.Add(GroupNotSyncedRetryPolicy.ComputeBackoff(outboxItem.AttemptCount));
                else
                    outboxItem.CompletedAt = DateTimeOffset.UtcNow;
            }
            else
            {
                var nonRetryable = res.StatusCode is 400 or 401 or 403 or 404 or 422;
                outboxItem.LastError = res.ErrorMessage ?? $"HTTP {res.StatusCode}";
                outboxItem.Status = nonRetryable ? "dead_letter" : "pending";
                if (nonRetryable) outboxItem.CompletedAt = DateTimeOffset.UtcNow;
                if (!nonRetryable)
                    outboxItem.NextAttemptAt = now.AddSeconds(5);
            }

            deliveries.Add(new FederatedGroupServerDeliveryResult(
                TargetServerDomain: targetDomain,
                OutboxId: outboxItem.Id,
                IdempotencyKey: outboxItem.IdempotencyKey,
                Status: outboxItem.Status,
                EnvelopeCount: envelopeCount));
        }

        await _db.SaveChangesAsync(ct);

        return Ok(new FederatedGroupSendResponse(groupId, deliveries));
    }

    // --- PIR Private Online Status Federated Proxy ---

    public sealed record FederatedPirQueryRequest(string QueryBase64);

    [Authorize(Policy = ScopePolicies.Session)]
    [RequireActiveDevice]
    [EnableRateLimiting("federation-media")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "PirFederation_ProxyAndS2S_RejectUnauthenticatedAndUnsignedRequests")]
    [HttpGet("status/meta/{serverDomain}")]
    public async Task<IActionResult> GetFederatedPirMetaAsync(string serverDomain, CancellationToken ct = default)
    {
        if (!_options.CurrentValue.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "FEDERATION_DISABLED" });
        if (!FederationDomain.TryNormalize(serverDomain, out var targetDomain))
            return BadRequest(new { error = "INVALID_SERVER_DOMAIN" });

        var limitDecision = _devicePeerLimiter.TryAcquire(User.GetDeviceId(), targetDomain, FederationRateLimitCategory.Media);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(targetDomain, limitDecision);

        var res = await _httpClient.SendSignedAsync(targetDomain, HttpMethod.Get, "/v1/s2s/status/meta", ct: ct);
        if (!res.IsSuccess || string.IsNullOrWhiteSpace(res.ResponseBody))
            return StatusCode(res.StatusCode, new { error = res.ErrorMessage ?? "S2S_PIR_META_PROXY_FAILED" });
        return Content(res.ResponseBody, "application/json");
    }

    [Authorize(Policy = ScopePolicies.Session)]
    [RequireActiveDevice]
    [EnableRateLimiting("federation-media")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "PirFederation_ProxyAndS2S_RejectUnauthenticatedAndUnsignedRequests")]
    [RequestSizeLimit(768 * 1024)]
    [HttpPost("status/query/{serverDomain}")]
    public async Task<IActionResult> ProxyFederatedPirQueryAsync(
        string serverDomain,
        [FromBody] FederatedPirQueryRequest? body,
        CancellationToken ct = default)
    {
        if (!_options.CurrentValue.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "FEDERATION_DISABLED" });
        if (!FederationDomain.TryNormalize(serverDomain, out var targetDomain))
            return BadRequest(new { error = "INVALID_SERVER_DOMAIN" });
        if (body is null || string.IsNullOrWhiteSpace(body.QueryBase64))
            return BadRequest(new { error = "EMPTY_QUERY" });
        if (body.QueryBase64.Length > 700_000)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = "QUERY_TOO_LARGE" });

        var limitDecision = _devicePeerLimiter.TryAcquire(User.GetDeviceId(), targetDomain, FederationRateLimitCategory.Media);
        if (!limitDecision.Allowed)
            return BuildPeerRateLimitedResult(targetDomain, limitDecision);

        var payload = System.Text.Json.JsonSerializer.Serialize(new { queryBase64 = body.QueryBase64 });
        var res = await _httpClient.SendSignedAsync(targetDomain, HttpMethod.Post, "/v1/s2s/status/query", payload, ct: ct);
        if (!res.IsSuccess || string.IsNullOrWhiteSpace(res.ResponseBody))
            return StatusCode(res.StatusCode, new { error = res.ErrorMessage ?? "S2S_PIR_QUERY_PROXY_FAILED" });
        return Content(res.ResponseBody, "application/json");
    }
}
