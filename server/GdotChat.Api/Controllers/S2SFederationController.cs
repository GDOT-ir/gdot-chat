using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Mapping;
using GdotChat.Application.Options;
using GdotChat.Application.SealedSender;
using GdotChat.Application.Security;
using GdotChat.Application.Services;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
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
/// Round 9: Server-to-Server endpoints (<c>/v1/s2s/*</c>), gated by <see cref="S2SAuthFilter"/>.
/// </summary>
[AllowAnonymous]
[ServiceFilter(typeof(S2SAuthFilter))]
[ApiController]
[Route("v1/s2s")]
public sealed class S2SFederationController : ControllerBase
{
    private readonly AppDbContext _db;
    private readonly IUserService _userService;
    private readonly IDeviceService _deviceService;
    private readonly IDeviceListService _deviceListService;
    private readonly IKtService _ktService;
    private readonly IPreKeyBundleRateLimiter _preKeyRateLimiter;
    private readonly IMessageNotifier _notifier;
    private readonly IEnvelopeNotifyQueue _notifyQueue;
    private readonly IOptionsMonitor<FederationOptions> _federation;
    private readonly RelayOptions _relayOptions;
    private readonly ServerInfoOptions _serverInfo;
    private readonly SealedSenderOptions _sealedSender;
    private readonly KtOptions _ktOptions;
    private readonly IFederationSigner _federationSigner;
    private readonly IKtSigner _ktSigner;
    private readonly ISenderCertSigner _senderCertSigner;
    private readonly IdentityClock _identityClock;
    private readonly IAttachmentStorage _attachmentStorage;
    private readonly ILogger<S2SFederationController> _logger;
    private readonly IFederationRelayEncryptionKey _relayEncryptionKey;
    private readonly IFederationPeerRegistry? _peerRegistry;
    private readonly IMeshRoutingTable? _routingTable;
    private readonly IMeshRateLimiters? _meshRateLimiters;
    private readonly IPeerCircuitBreaker? _circuitBreaker;
    private readonly IRemoteDeviceListResolver? _remoteDeviceListResolver;
    private readonly IPeerRateLimiter? _peerRateLimiter;
    private static readonly JsonSerializerOptions RelayJsonOptions = new(JsonSerializerDefaults.Web);

    public S2SFederationController(
        AppDbContext db,
        IUserService userService,
        IDeviceService deviceService,
        IDeviceListService deviceListService,
        IKtService ktService,
        IPreKeyBundleRateLimiter preKeyRateLimiter,
        IMessageNotifier notifier,
        IEnvelopeNotifyQueue notifyQueue,
        IOptionsMonitor<FederationOptions> federation,
        IOptions<RelayOptions> relayOptions,
        IOptions<ServerInfoOptions> serverInfo,
        IOptions<SealedSenderOptions> sealedSender,
        IOptions<KtOptions> ktOptions,
        IFederationSigner federationSigner,
        IKtSigner ktSigner,
        ISenderCertSigner senderCertSigner,
        IAttachmentStorage attachmentStorage,
        ILogger<S2SFederationController>? logger = null,
        IdentityClock? identityClock = null,
        IFederationRelayEncryptionKey? relayEncryptionKey = null,
        IFederationPeerRegistry? peerRegistry = null,
        IMeshRoutingTable? routingTable = null,
        IMeshRateLimiters? meshRateLimiters = null,
        IPeerCircuitBreaker? circuitBreaker = null,
        IRemoteDeviceListResolver? remoteDeviceListResolver = null,
        IPeerRateLimiter? peerRateLimiter = null)
    {
        _db = db;
        _userService = userService;
        _deviceService = deviceService;
        _deviceListService = deviceListService;
        _ktService = ktService;
        _preKeyRateLimiter = preKeyRateLimiter;
        _notifier = notifier;
        _notifyQueue = notifyQueue;
        _federation = federation;
        _relayOptions = relayOptions.Value;
        _serverInfo = serverInfo.Value;
        _sealedSender = sealedSender.Value;
        _ktOptions = ktOptions.Value;
        _federationSigner = federationSigner;
        _ktSigner = ktSigner;
        _senderCertSigner = senderCertSigner;
        _attachmentStorage = attachmentStorage;
        _logger = logger ?? Microsoft.Extensions.Logging.Abstractions.NullLogger<S2SFederationController>.Instance;
        _identityClock = identityClock ?? IdentityClock.System;
        _relayEncryptionKey = relayEncryptionKey ?? new DisabledFederationRelayEncryptionKey();
        _peerRegistry = peerRegistry;
        _routingTable = routingTable;
        _meshRateLimiters = meshRateLimiters;
        _circuitBreaker = circuitBreaker;
        _remoteDeviceListResolver = remoteDeviceListResolver;
        _peerRateLimiter = peerRateLimiter;
    }

    private string AuthenticatedOrigin =>
        (string)HttpContext.Items[S2SAuthFilter.OriginDomainItemKey]!;

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401")]
    [HttpGet("users/{username}")]
    public async Task<ActionResult<S2SUserLookupResponse>> LookupUserAsync(
        string username,
        CancellationToken ct)
    {
        var normalized = username.Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(normalized))
            return BadRequest(new { error = "INVALID_USERNAME" });

        var user = await _userService.FindByUsernameAsync(normalized, ct);
        if (user is null)
            return NotFound(new { error = "USER_NOT_FOUND" });

        var lists = await _deviceListService.GetListsAsync(user.Id, fromVersion: 1, limit: 1000, ct);
        var latest = lists.Count > 0 ? lists[^1] : null;

        KtInclusionDto? inclusion = null;
        KtCheckpointDto? checkpoint = null;
        if (latest is not null)
        {
            inclusion = await _ktService.GetInclusionAsync(Guid.Empty, user.Id, latest.Version, treeSize: null, ct);
            checkpoint = await _ktService.GetCheckpointAsync(Guid.Empty, ct);
        }

        var fed = _federation.CurrentValue;
        var serverInfo = BuildServerInfo(fed);

        return Ok(new S2SUserLookupResponse(
            UserId: user.Id,
            Username: user.Username,
            ServerDomain: serverInfo.ServerDomain,
            ServerId: serverInfo.ServerId,
            LatestDeviceList: latest,
            KtInclusion: inclusion,
            KtCheckpoint: checkpoint,
            ServerInfo: serverInfo));
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec73_GetUserDeviceLists_EnforcesSharedGroupAndIndistinguishable404")]
    [HttpGet("users/by-id/{userId:guid}/device-lists")]
    public async Task<ActionResult<S2SDeviceListsResponse>> GetUserDeviceListsAsync(
        Guid userId,
        [FromQuery] long fromVersion = 1,
        [FromQuery] int limit = 64,
        CancellationToken ct = default)
    {
        var origin = AuthenticatedOrigin;
        var maxPerMin = Math.Max(1, _federation.CurrentValue.DefaultPeerRateLimitPerMinute);
        if (_peerRateLimiter is not null && !_peerRateLimiter.TryAcquire($"dl-origin:{origin}", maxPerMin))
        {
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "DEVICE_LIST_RATE_LIMITED" });
        }

        if (userId == Guid.Empty)
            return NotFound(new { error = "USER_NOT_FOUND" });

        // SEC-73 + SEC-30: Single query returning the user ID ONLY when the user exists, is not deleted,
        // AND shares at least one active federated group with the requesting origin server.
        // Nonexistent users, deleted users, and unrelated local users all return identical 404 USER_NOT_FOUND.
        var authorizedUserId = await _db.Users
            .AsNoTracking()
            .Where(u => u.Id == userId && !u.IsDeleted &&
                _db.FederatedGroupRoutes.Any(r =>
                    r.LeftAt == null &&
                    (r.RemoteServerDomain == origin || r.HomeServerDomain == origin) &&
                    (_db.GroupMembers.Any(gm => gm.GroupId == r.GroupId && gm.UserId == u.Id && gm.LeftAt == null) ||
                     _db.FederatedGroupRoutes.Any(r2 => r2.GroupId == r.GroupId && r2.RemoteUserId == u.Id && r2.LeftAt == null))))
            .Select(u => (Guid?)u.Id)
            .FirstOrDefaultAsync(ct);

        if (authorizedUserId is null)
            return NotFound(new { error = "USER_NOT_FOUND" });

        var safeFrom = Math.Max(1L, fromVersion);
        var safeLimit = Math.Clamp(limit, 1, 64);
        var rows = await _deviceListService.GetListsAsync(authorizedUserId.Value, safeFrom, safeLimit + 1, ct);
        var hasMore = rows.Count > safeLimit;
        var page = hasMore ? rows.Take(safeLimit).ToList() : rows.ToList();

        KtInclusionDto? inclusion = null;
        KtCheckpointDto? checkpoint = null;
        if (!hasMore && page.Count > 0)
        {
            inclusion = await _ktService.GetInclusionAsync(Guid.Empty, authorizedUserId.Value, page[^1].Version, treeSize: null, ct);
            checkpoint = await _ktService.GetCheckpointAsync(Guid.Empty, ct);
        }

        var domain = FederationDomain.TryNormalize(_federation.CurrentValue.ServerDomain, out var d) ? d : string.Empty;
        return Ok(new S2SDeviceListsResponse(authorizedUserId.Value, domain, page, hasMore, inclusion, checkpoint));
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401")]
    [HttpGet("users/{userId:guid}/prekeys")]
    public async Task<ActionResult<S2SPreKeyBundlesResponse>> GetPreKeysAsync(
        Guid userId,
        CancellationToken ct)
    {
        var userExists = await _db.Users.AnyAsync(u => u.Id == userId && !u.IsDeleted, ct);
        if (!userExists)
            return NotFound(new { error = "USER_NOT_FOUND" });

        var devices = await _db.Devices
            .AsNoTracking()
            .Where(d => d.UserId == userId)
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
            .OrderBy(d => d.CreatedAt)
            .ToListAsync(ct);

        var callerKey = $"s2s:{AuthenticatedOrigin}";
        var bundles = new List<PreKeyBundleDto>(devices.Count);
        foreach (var dev in devices)
        {
            if (!_preKeyRateLimiter.TryAcquire(callerKey, userId, dev.Id, out var retryAfter))
            {
                Response.Headers.RetryAfter = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds)).ToString(System.Globalization.CultureInfo.InvariantCulture);
                return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "PREKEY_RATE_LIMITED" });
            }

            var bundle = await _deviceService.GetPreKeyBundleAsync(userId, dev.Id, ct);
            bundles.Add(bundle);
        }

        var domain = FederationDomain.TryNormalize(_federation.CurrentValue.ServerDomain, out var d) ? d : string.Empty;
        return Ok(new S2SPreKeyBundlesResponse(userId, domain, bundles));
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401")]
    [HttpPost("messages")]
    public Task<ActionResult<S2SDeliverMessageResponse>> DeliverMessageAsync(
        [FromBody] S2SDeliverMessageRequest request,
        CancellationToken ct) =>
        DeliverMessageCoreAsync(
            AuthenticatedOrigin,
            request,
            Request.Headers[S2SHeaders.IdempotencyKey].FirstOrDefault(),
            ct);

    internal async Task<ActionResult<S2SDeliverMessageResponse>> DeliverMessageCoreAsync(
        string origin,
        S2SDeliverMessageRequest request,
        string? headerIdempotencyKey,
        CancellationToken ct,
        List<EnvelopeNotifyItem>? deferredNotifications = null)
    {

        // Verify OriginServerDomain in payload matches authenticated S2S caller (anti-spoofing).
        if (!FederationDomain.TryNormalize(request.OriginServerDomain, out var bodyOrigin) ||
            !string.Equals(bodyOrigin, origin, StringComparison.Ordinal))
        {
            return StatusCode(StatusCodes.Status403Forbidden, new
            {
                error = "ORIGIN_MISMATCH",
                message = "Payload OriginServerDomain does not match authenticated S2S caller.",
            });
        }

        var idempotencyKey = !string.IsNullOrWhiteSpace(request.IdempotencyKey)
            ? request.IdempotencyKey.Trim()
            : headerIdempotencyKey?.Trim();

        if (string.IsNullOrWhiteSpace(idempotencyKey) || idempotencyKey.Length > 128)
            return BadRequest(new { error = "INVALID_IDEMPOTENCY_KEY" });

        // Scope idempotency key to origin domain so peers cannot collide with each other.
        var scopedKey = $"{origin}:{idempotencyKey}";
        if (scopedKey.Length > 128)
            scopedKey = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(scopedKey))).ToLowerInvariant();

        var existing = await _db.MessageEnvelopes
            .AsNoTracking()
            .FirstOrDefaultAsync(e => e.IdempotencyKey == scopedKey, ct);
        if (existing is not null)
        {
            return Ok(new S2SDeliverMessageResponse(existing.Id, Deduplicated: true));
        }

        if (string.IsNullOrWhiteSpace(request.CiphertextBase64))
            return BadRequest(new { error = "EMPTY_CIPHERTEXT" });

        byte[] ciphertext;
        try
        {
            ciphertext = DtoMapper.FromBase64(request.CiphertextBase64);
        }
        catch (FormatException)
        {
            return BadRequest(new { error = "INVALID_CIPHERTEXT_BASE64" });
        }

        if (ciphertext.Length == 0 || ciphertext.Length > _relayOptions.MaxCiphertextBytes)
            return BadRequest(new { error = "CIPHERTEXT_SIZE_INVALID" });

        var recipient = await _db.Devices
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
            .FirstOrDefaultAsync(d => d.Id == request.RecipientDeviceId && d.UserId == request.RecipientUserId && !d.User.IsDeleted, ct);
        if (recipient is null)
            return NotFound(new { error = "RECIPIENT_DEVICE_NOT_FOUND" });

        if (request.Sealed)
        {
            // Enforce contacts-only delivery access key when recipient does not allow unidentified from anyone
            if (!recipient.AllowUnidentifiedFromAnyone)
            {
                if (recipient.DeliveryAccessKeyHash is not { Length: 32 } || string.IsNullOrWhiteSpace(request.DeliveryAccessKeyBase64))
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "DELIVERY_ACCESS_KEY_REQUIRED" });

                if (!SenderCertCodec.VerifyRawDeliveryAccessKey(recipient.DeliveryAccessKeyHash, request.DeliveryAccessKeyBase64))
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "DELIVERY_ACCESS_KEY_MISMATCH" });
            }
        }
        else if (request.MessageType is not (2 or 3 or 4))
        {
            return BadRequest(new { error = "INVALID_MESSAGE_TYPE" });
        }

        var now = DateTimeOffset.UtcNow;

        // SEC-38: enforce overall per-recipient count/byte quota on federated inbound delivery.
        var fedUsage = await PendingInboxQuota.GetUsageAsync(
            _db, recipient.Id, senderDeviceId: null, now, ct, includeSealedCount: request.Sealed);
        var fedQuotaError = PendingInboxQuota.Check(
            fedUsage,
            ciphertext.Length,
            _relayOptions,
            checkSenderSubQuota: false,
            sealedMaxCount: request.Sealed ? _sealedSender.MaxPendingSealedPerDevice : null);
        if (fedQuotaError is not null)
        {
            return StatusCode(
                StatusCodes.Status507InsufficientStorage,
                new { error = RecipientInboxFullException.DefaultCode, message = fedQuotaError });
        }

        var envelope = new MessageEnvelope
        {
            Id = Guid.NewGuid(),
            SenderDeviceId = null,
            RecipientDeviceId = recipient.Id,
            MessageType = request.Sealed ? 0 : request.MessageType,
            Sealed = request.Sealed,
            GroupId = request.GroupId,
            Ciphertext = ciphertext,
            // For sealed sender, omit OriginServerDomain on the stored envelope to preserve metadata minimization.
            OriginServerDomain = request.Sealed ? null : origin,
            IdempotencyKey = scopedKey,
            CreatedAt = now,
            ExpiresAt = now.AddDays(_relayOptions.EnvelopeTtlDays),
        };

        _db.MessageEnvelopes.Add(envelope);
        await _db.SaveChangesAsync(ct);

        var notifyItem = new EnvelopeNotifyItem(recipient.Id, envelope.Id);
        if (deferredNotifications is not null)
        {
            deferredNotifications.Add(notifyItem);
        }
        else if (!_notifyQueue.TryEnqueue(notifyItem))
        {
            await _notifier.NotifyEnvelopeAvailableAsync(recipient.Id, envelope.Id, ct);
        }

        return Created(string.Empty, new S2SDeliverMessageResponse(envelope.Id, Deduplicated: false));
    }

    // --- Round 9 Phase 9b: Cross-Server Encrypted Media Proxy ---

    /// <summary>
    /// Streams encrypted attachment chunks to an allow-listed peer server presenting the
    /// capability token (<c>X-Gdot-Download-Token</c>) carried inside the E2EE message.
    /// Does not expose MinIO or require recipient identity.
    /// </summary>
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "ProfilePhoto_FederatedS2S_RequiresValidTokenAndStreamsBytes")]
    [HttpGet("profile-photos/{blobId:guid}")]
    public async Task<IActionResult> GetProfilePhotoAsync(
        Guid blobId,
        [FromServices] IProfilePhotoStorage profilePhotoStorage,
        [FromServices] IOptions<ProfilePhotoOptions> profilePhotoOptions,
        CancellationToken ct = default)
    {
        var token = Request.Headers[FederationAttachmentToken.HeaderName].FirstOrDefault();
        if (!FederationAttachmentToken.Verify(_federationSigner, blobId, token))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "INVALID_DOWNLOAD_TOKEN" });

        var photo = await _db.ProfilePhotos
            .AsNoTracking()
            .FirstOrDefaultAsync(p => p.Id == blobId, ct);
        if (photo is null)
            return NotFound(new { error = "PROFILE_PHOTO_NOT_FOUND" });

        var size = await profilePhotoStorage.GetSizeAsync(blobId, ct);
        if (size is null)
            return NotFound(new { error = "PROFILE_PHOTO_BLOB_NOT_FOUND" });

        var maxBytes = profilePhotoOptions.Value.MaxBlobBytes > 0
            ? profilePhotoOptions.Value.MaxBlobBytes
            : ProfilePhotoOptions.DefaultMaxBlobBytes;
        if (size.Value > maxBytes)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = "PROFILE_PHOTO_TOO_LARGE" });

        Response.StatusCode = StatusCodes.Status200OK;
        Response.ContentType = "application/octet-stream";
        Response.ContentLength = size.Value;
        try
        {
            await profilePhotoStorage.GetAsync(blobId, Response.Body, ct);
        }
        catch (FileNotFoundException)
        {
            if (!Response.HasStarted)
                return NotFound(new { error = "PROFILE_PHOTO_BLOB_NOT_FOUND" });
            HttpContext.Abort();
        }
        return new EmptyResult();
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "S2SAttachment_RequiresValidCapabilityToken_AndStreamsEncryptedBytes")]
    [HttpGet("attachments/{attachmentId:guid}")]
    public async Task<IActionResult> GetAttachmentAsync(
        Guid attachmentId,
        [FromQuery] int? chunk = null,
        CancellationToken ct = default)
    {
        var token = Request.Headers[FederationAttachmentToken.HeaderName].FirstOrDefault();
        if (!FederationAttachmentToken.Verify(_federationSigner, attachmentId, token))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "INVALID_DOWNLOAD_TOKEN" });

        var attachment = await _db.Attachments
            .AsNoTracking()
            .FirstOrDefaultAsync(a => a.Id == attachmentId, ct);

        if (attachment is null || attachment.ExpiresAt <= DateTimeOffset.UtcNow)
            return NotFound(new { error = "ATTACHMENT_NOT_FOUND" });

        if (attachment.Status != AttachmentStatus.Ready)
            return Conflict(new { error = "ATTACHMENT_NOT_READY" });

        if (chunk is int idx && (idx < 0 || idx >= attachment.ChunkCount))
            return BadRequest(new { error = "CHUNK_INDEX_OUT_OF_RANGE" });

        Response.Headers["X-Gdot-Chunk-Count"] = attachment.ChunkCount.ToString(System.Globalization.CultureInfo.InvariantCulture);
        Response.Headers["X-Gdot-Chunk-Size"] = attachment.ChunkSizeBytes.ToString(System.Globalization.CultureInfo.InvariantCulture);
        Response.Headers["X-Gdot-Plain-Size"] = attachment.PlainSizeBytes.ToString(System.Globalization.CultureInfo.InvariantCulture);

        // PERF-10: stream each encrypted chunk straight into Response.Body instead of collecting the
        // whole blob in a MemoryStream and copying it again with ToArray() (which held ~2x the file
        // size in RAM per federated download). Peak memory is now one storage read buffer.
        var firstIdx = chunk ?? 0;
        var lastIdx = chunk ?? attachment.ChunkCount - 1;

        // Pre-flight: size every chunk we are about to send (cheap S3 HEAD/stat, no body download) so
        // that (a) a missing blob still yields a clean 404 before any byte is written, and
        // (b) Content-Length can be preserved exactly as the old File(...) result did.
        long totalBytes = 0;
        for (var i = firstIdx; i <= lastIdx; i++)
        {
            var size = await _attachmentStorage.GetChunkSizeAsync(attachmentId, i, ct);
            if (size is null)
                return NotFound(new { error = "ATTACHMENT_BLOB_NOT_FOUND" });
            totalBytes += size.Value;
        }

        Response.StatusCode = StatusCodes.Status200OK;
        Response.ContentType = "application/octet-stream";
        Response.ContentLength = totalBytes;

        try
        {
            for (var i = firstIdx; i <= lastIdx; i++)
            {
                await _attachmentStorage.GetChunkAsync(attachmentId, i, Response.Body, ct);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return new EmptyResult();
        }
        catch (Exception ex)
        {
            if (!Response.HasStarted)
            {
                // Nothing sent yet (e.g. first chunk vanished between stat and read): reset and 404.
                if (ex is FileNotFoundException)
                {
                    Response.ContentLength = null;
                    return NotFound(new { error = "ATTACHMENT_BLOB_NOT_FOUND" });
                }
                throw;
            }

            // Headers (and possibly earlier chunks) are already on the wire: abort the connection so
            // the peer sees a reset instead of silently storing a truncated blob as a 200.
            _logger.LogWarning(
                ex,
                "S2S attachment {AttachmentId} failed mid-stream after response started; aborting connection",
                attachmentId);
            HttpContext.Abort();
            return new EmptyResult();
        }

        return new EmptyResult();
    }

    // --- Round 9 Phase 9b: Home-Server Anchored Federated Groups ---

    /// <summary>
    /// Registers or updates federated group routes, local shadow group metadata, and signed
    /// membership ops synced from the group's home server.
    /// </summary>
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.Enforced, HomeServerBinding = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec72_RoguePeer_CannotReanchorExistingGroupOrInjectMembers_DirectS2S")]
    [HttpPost("groups/{groupId:guid}/sync")]
    public Task<ActionResult<S2SGroupSyncResponse>> SyncGroupAsync(
        Guid groupId,
        [FromBody] S2SGroupSyncRequest request,
        CancellationToken ct)
    {
        var origin = HttpContext.Items[S2SAuthFilter.OriginDomainItemKey] as string;
        if (string.IsNullOrWhiteSpace(origin))
            return Task.FromResult<ActionResult<S2SGroupSyncResponse>>(Unauthorized(new { error = "MISSING_S2S_ORIGIN" }));
        return SyncGroupCoreAsync(origin, groupId, request, ct);
    }

    internal async Task<ActionResult<S2SGroupSyncResponse>> SyncGroupCoreAsync(
        string origin,
        Guid groupId,
        S2SGroupSyncRequest request,
        CancellationToken ct)
    {
        if (request.GroupId != Guid.Empty && request.GroupId != groupId)
            return BadRequest(new { error = "GROUP_ID_MISMATCH" });

        if (!FederationDomain.TryNormalize(request.HomeServerDomain, out var homeDomain))
            return BadRequest(new { error = "INVALID_HOME_SERVER_DOMAIN" });

        if (!string.Equals(origin, homeDomain, StringComparison.Ordinal))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "ONLY_HOME_SERVER_MAY_SYNC_GROUP" });

        // SEC-78: early shared inbound count check (covers both direct S2S and relayed inner dispatch).
        var capCheck = FederationInboundCaps.CheckSyncCaps(request.Members, request.Ops);
        if (!capCheck.Ok)
            return BadRequest(new { error = capCheck.ErrorCode, message = capCheck.Message });

        // SEC-71: reject any non-null/non-empty group metadata on S2S group sync.
        if (!GroupMetadataGuard.IsEmpty(request.EncryptedMetadataBase64))
            return BadRequest(new { error = GroupMetadataGuard.ErrorCode, message = GroupMetadataGuard.ErrorMessage });

        // SEC-89: validate optional home-server-authoritative DeliveryAccessKeyHashBase64 ("" clears; Base64 32 bytes sets).
        var hasDeliveryKeyHashUpdate = false;
        byte[]? incomingDeliveryKeyHash = null;
        if (request.DeliveryAccessKeyHashBase64 is not null)
        {
            if (request.DeliveryAccessKeyHashBase64.Length == 0)
            {
                hasDeliveryKeyHashUpdate = true;
                incomingDeliveryKeyHash = null;
            }
            else if (request.DeliveryAccessKeyHashBase64.Length > 64)
            {
                return BadRequest(new { error = "INVALID_DELIVERY_ACCESS_KEY_HASH", message = "DeliveryAccessKeyHashBase64 exceeds length cap." });
            }
            else
            {
                try { incomingDeliveryKeyHash = Convert.FromBase64String(request.DeliveryAccessKeyHashBase64); }
                catch (FormatException)
                {
                    return BadRequest(new { error = "INVALID_DELIVERY_ACCESS_KEY_HASH", message = "DeliveryAccessKeyHashBase64 is not valid Base64." });
                }
                if (incomingDeliveryKeyHash.Length != 32)
                    return BadRequest(new { error = "INVALID_DELIVERY_ACCESS_KEY_HASH", message = "DeliveryAccessKeyHash must be 32 bytes (SHA-256)." });
                hasDeliveryKeyHashUpdate = true;
            }
        }

        var now = _identityClock.UtcNow;
        var ownDomain = FederationDomain.TryNormalize(_federation.CurrentValue.ServerDomain, out var d) ? d : string.Empty;

        // SEC-72: HomeServerDomain anchoring — first anchor stays; local-home groups reject foreign sync.
        var existingRoutes = await _db.FederatedGroupRoutes
            .Where(r => r.GroupId == groupId)
            .ToListAsync(ct);
        var groupRow = await _db.ChatGroups.FirstOrDefaultAsync(g => g.Id == groupId, ct);

        if (existingRoutes.Any(r => !string.Equals(r.HomeServerDomain, homeDomain, StringComparison.Ordinal)))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "ONLY_HOME_SERVER_MAY_SYNC_GROUP" });

        if (groupRow is not null && existingRoutes.Count == 0 && !string.Equals(homeDomain, ownDomain, StringComparison.Ordinal))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "ONLY_HOME_SERVER_MAY_SYNC_GROUP" });

        // SEC-73: Verify entire membership op batch cryptographically (P-256 + verified device list + chain rules)
        // before ANY write. Any invalid op returns 4xx/503 with zero DB mutations.
        var isNewGroup = groupRow is null && existingRoutes.Count == 0;
        var incomingOps = request.Ops ?? Array.Empty<FederatedGroupOpDto>();
        var verify = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            _db,
            groupId,
            ownDomain,
            homeDomain,
            incomingOps,
            _remoteDeviceListResolver,
            _identityClock,
            requireGenesisForNewGroup: isNewGroup,
            ct);

        if (!verify.Ok)
            return StatusCode(verify.StatusCode, new { error = verify.ErrorCode, message = verify.Detail });

        // SEC-72 + SEC-73: Commit ops, routes, shadow group, and chain-derived local members in one transaction.
        var syncedRoutes = 0;
        var syncedOps = 0;
        if (verify.State.Epoch > 0)
        {
            await using var tx = _db.Database.IsRelational() && _db.Database.CurrentTransaction is null
                ? await _db.Database.BeginTransactionAsync(ct)
                : null;

            foreach (var opRec in verify.NewOps)
            {
                _db.GroupMembershipOps.Add(opRec);
                syncedOps++;
            }

            syncedRoutes = FederatedGroupSyncVerifier.SyncRoutesFromChain(
                _db, groupId, homeDomain, verify.State, existingRoutes, now);

            var ownChainIds = verify.State.Members
                .Where(m => m.ServerDomain is not null &&
                            FederationDomain.TryNormalize(m.ServerDomain, out var md) &&
                            string.Equals(md, ownDomain, StringComparison.Ordinal))
                .Select(m => m.UserId)
                .Distinct()
                .ToList();

            if (groupRow is null && ownChainIds.Count > 0)
            {
                var firstLocalUser = await _db.Users
                    .AsNoTracking()
                    .Where(u => ownChainIds.Contains(u.Id) && !u.IsDeleted)
                    .Select(u => (Guid?)u.Id)
                    .FirstOrDefaultAsync(ct);

                if (firstLocalUser is Guid localCreator)
                {
                    groupRow = new ChatGroup
                    {
                        Id = groupId,
                        EncryptedMetadata = null,
                        CreatedByUserId = localCreator,
                        CreatedAt = now,
                        LastActivityAt = now,
                    };
                    _db.ChatGroups.Add(groupRow);
                }
            }

            if (groupRow is not null)
            {
                await FederatedGroupSyncVerifier.SyncLocalMembersFromChainAsync(
                    _db, groupId, ownDomain, verify.State, now, ct);

                // SEC-89: if any newly committed op is Remove or Leave, clear DeliveryAccessKeyHash unconditionally
                // so the old key is rejected until the home server propagates the rotated hash.
                var hasRemovalOrLeaveOp = verify.NewOps.Any(o =>
                {
                    try
                    {
                        var dec = GroupMembershipCodec.Decode(o.Body);
                        return dec.Op == GroupMembershipCodec.Op.Remove || dec.Op == GroupMembershipCodec.Op.Leave;
                    }
                    catch { return false; }
                });
                if (hasRemovalOrLeaveOp)
                {
                    groupRow.DeliveryAccessKeyHash = null;
                }
                else if (hasDeliveryKeyHashUpdate)
                {
                    groupRow.DeliveryAccessKeyHash = incomingDeliveryKeyHash;
                }
            }

            try
            {
                await _db.SaveChangesAsync(ct);
                if (tx is not null)
                    await tx.CommitAsync(ct);
            }
            catch (DbUpdateException ex) when (PostgresUniqueViolation.IsUniqueViolation(ex))
            {
                if (tx is not null)
                    await tx.RollbackAsync(CancellationToken.None);
                _db.ChangeTracker.Clear();
                return StatusCode(StatusCodes.Status409Conflict, new { error = GroupSyncConflictException.DefaultCode });
            }
        }

        return Ok(new S2SGroupSyncResponse(groupId, syncedRoutes, syncedOps));
    }

    /// <summary>
    /// Serves signed group membership ops from the group's home server to participating peer servers.
    /// </summary>
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.Enforced, HomeServerBinding = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "S2SFederatedGroups_SyncOpsAndBatchedMessagesDeliverAndDeduplicate")]
    [HttpGet("groups/{groupId:guid}/ops")]
    public async Task<ActionResult<S2SGroupOpsResponse>> GetGroupOpsAsync(
        Guid groupId,
        [FromQuery] int afterEpoch = 0,
        [FromQuery] int? limit = null,
        CancellationToken ct = default)
    {
        var origin = HttpContext.Items[S2SAuthFilter.OriginDomainItemKey] as string;
        if (string.IsNullOrWhiteSpace(origin))
            return Unauthorized(new { error = "MISSING_S2S_ORIGIN" });

        var homeDomain = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .Where(r => r.GroupId == groupId)
            .Select(r => r.HomeServerDomain)
            .FirstOrDefaultAsync(ct);

        if (homeDomain is null)
            return NotFound(new { error = "FEDERATED_GROUP_NOT_FOUND" });

        var peerParticipates = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .AnyAsync(r =>
                r.GroupId == groupId &&
                r.LeftAt == null &&
                (r.RemoteServerDomain == origin || r.HomeServerDomain == origin),
                ct);

        if (!peerParticipates)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "PEER_NOT_IN_GROUP" });

        var routes = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .Where(r => r.GroupId == groupId)
            .OrderBy(r => r.LeftAt != null)
            .ThenBy(r => r.RemoteUserId)
            .Take(GroupService.DefaultMaxMembers)
            .ToListAsync(ct);

        var page = await new GroupMembershipAuthority(_db, IdentityClock.System)
            .ListPageAsync(groupId, afterEpoch, limit, null, ct);

        var memberDtos = routes
            .Select(r => new FederatedGroupMemberRouteDto(r.RemoteUserId, r.RemoteServerDomain, r.Role, r.LeftAt == null))
            .ToList();
        var opDtos = page.Items
            .Select(o => new FederatedGroupOpDto(
                o.Epoch,
                Convert.ToBase64String(o.Body),
                Convert.ToBase64String(o.Signature),
                o.SignerUserId,
                o.SignerDeviceId,
                o.CreatedAt))
            .ToList();

        Response.Headers["X-Has-More"] = page.HasMore ? "true" : "false";
        if (page.NextAfterEpoch is int next)
            Response.Headers["X-Next-After-Epoch"] = next.ToString(System.Globalization.CultureInfo.InvariantCulture);

        return Ok(new S2SGroupOpsResponse(groupId, homeDomain, memberDtos, opDtos, page.HasMore, page.NextAfterEpoch));
    }

    /// <summary>
    /// Receives a batched <c>O(servers)</c> set of encrypted group message envelopes from an
    /// allow-listed peer server, deduplicates by idempotency key, persists them with <c>GroupId</c>
    /// and <c>OriginServerDomain</c>, and notifies local recipient devices via SignalR.
    /// </summary>
    /// <summary>
    /// SEC-36: retires FederatedGroupRoute rows for a deleted user on peer servers.
    /// SEC-30 intentional exception: this endpoint explicitly targets a deleted user's route
    /// rows and is authenticated by the deleted user's home server via S2SAuthFilter; spoofed
    /// requests from any other server are rejected with 403.
    /// </summary>
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, HomeServerBinding = BoundaryCheck.Enforced, GuardTest = "S2SFederatedGroups_SyncOpsAndBatchedMessagesDeliverAndDeduplicate")]
    [HttpPost("groups/{groupId:guid}/routes/retire")]
    public async Task<ActionResult<S2SGroupRouteRetireResponse>> RetireGroupRouteAsync(
        Guid groupId,
        [FromBody] S2SGroupRouteRetireRequest request,
        CancellationToken ct)
    {
        var origin = HttpContext.Items[S2SAuthFilter.OriginDomainItemKey] as string;
        if (string.IsNullOrWhiteSpace(origin))
            return Unauthorized(new { error = "MISSING_S2S_ORIGIN" });

        if (request.GroupId != Guid.Empty && request.GroupId != groupId)
            return BadRequest(new { error = "GROUP_ID_MISMATCH" });

        if (request.UserId == Guid.Empty)
            return BadRequest(new { error = "INVALID_USER_ID" });

        if (!FederationDomain.TryNormalize(request.UserHomeServerDomain, out var userHomeDomain))
            return BadRequest(new { error = "INVALID_USER_HOME_SERVER_DOMAIN" });

        if (!string.Equals(origin, userHomeDomain, StringComparison.Ordinal))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "ONLY_USER_HOME_SERVER_MAY_RETIRE_ROUTE" });

        var removed = await _db.FederatedGroupRoutes
            .Where(r => r.GroupId == groupId
                && r.RemoteUserId == request.UserId
                && r.RemoteServerDomain == userHomeDomain)
            .ExecuteDeleteAsync(ct);

        return Ok(new S2SGroupRouteRetireResponse(groupId, request.UserId, removed));
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec75_RoguePeer_GroupMessagesEnforcesAccessKeyAndRecipientMembership_DirectS2S")]
    [HttpPost("groups/{groupId:guid}/messages")]
    public Task<ActionResult<S2SGroupMessagesResponse>> DeliverGroupMessagesAsync(
        Guid groupId,
        [FromBody] S2SGroupMessagesRequest request,
        CancellationToken ct)
    {
        var origin = HttpContext.Items[S2SAuthFilter.OriginDomainItemKey] as string;
        if (string.IsNullOrWhiteSpace(origin))
            return Task.FromResult<ActionResult<S2SGroupMessagesResponse>>(Unauthorized(new { error = "MISSING_S2S_ORIGIN" }));
        return DeliverGroupMessagesCoreAsync(origin, groupId, request, ct);
    }

    internal async Task<ActionResult<S2SGroupMessagesResponse>> DeliverGroupMessagesCoreAsync(
        string origin,
        Guid groupId,
        S2SGroupMessagesRequest request,
        CancellationToken ct,
        List<EnvelopeNotifyItem>? deferredNotifications = null)
    {

        if (!FederationDomain.TryNormalize(request.OriginServerDomain, out var reqOrigin) ||
            !string.Equals(origin, reqOrigin, StringComparison.Ordinal))
        {
            return BadRequest(new { error = "ORIGIN_DOMAIN_MISMATCH" });
        }

        if (request.Envelopes is null || request.Envelopes.Count == 0)
            return BadRequest(new { error = "EMPTY_ENVELOPE_BATCH" });

        var msgCap = FederationInboundCaps.CheckMessageCaps(request.Envelopes);
        if (!msgCap.Ok)
            return BadRequest(new { error = msgCap.ErrorCode, message = msgCap.Message });

        var routeExists = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .AnyAsync(r => r.GroupId == groupId && r.LeftAt == null &&
                (r.RemoteServerDomain == origin || r.HomeServerDomain == origin), ct);

        if (!routeExists)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "GROUP_ROUTE_NOT_AUTHORIZED" });

        // SEC-75: Fail closed if this server has not synced the local ChatGroup row yet (no local
        // GroupMembers or DeliveryAccessKeyHash to verify against; avoids orphaned GroupId = null envelopes).
        var group = await _db.ChatGroups
            .AsNoTracking()
            .Where(g => g.Id == groupId)
            .Select(g => new { g.Id, g.DeliveryAccessKeyHash })
            .FirstOrDefaultAsync(ct);
        if (group is null)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "GROUP_NOT_SYNCED" });

        var now = DateTimeOffset.UtcNow;
        var results = new List<S2SGroupMessageResultDto>(request.Envelopes.Count);
        var toNotify = new List<(Guid DeviceId, Guid EnvelopeId)>();

        // PERF-13: the loop used to run up to 2 SELECTs per envelope (idempotency lookup + recipient
        // device lookup). Precompute both in at most 2 batched queries; these are pure reads, and
        // nothing is saved until after the loop, so per-item results are identical.
        static string ScopedKeyFor(string originDomain, Guid gid, string idempotencyKey)
        {
            var key = $"{originDomain}:grp:{gid:N}:{idempotencyKey.Trim()}";
            return key.Length > 128
                ? Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant()
                : key;
        }

        var scopedKeys = request.Envelopes
            .Where(e => !string.IsNullOrWhiteSpace(e.IdempotencyKey) && e.IdempotencyKey.Length <= 100)
            .Select(e => ScopedKeyFor(origin, groupId, e.IdempotencyKey))
            .Distinct()
            .ToList();
        var existingByKey = new Dictionary<string, Guid>(StringComparer.Ordinal);
        if (scopedKeys.Count > 0)
        {
            var existingRows = await _db.MessageEnvelopes
                .AsNoTracking()
                .Where(e => e.IdempotencyKey != null && scopedKeys.Contains(e.IdempotencyKey))
                .Select(e => new { e.Id, e.IdempotencyKey })
                .Take(scopedKeys.Count)
                .ToListAsync(ct);
            foreach (var row in existingRows)
                existingByKey.TryAdd(row.IdempotencyKey!, row.Id);
        }

        var recipientDeviceIds = request.Envelopes.Select(e => e.RecipientDeviceId).Distinct().ToList();
        // SEC-38: batch check overall per-recipient count/byte quota across all target devices in one query.
        var fedUsageMap = await PendingInboxQuota.GetBatchUsageAsync(
            _db, recipientDeviceIds, senderDeviceId: null, now, ct, includeSealedCount: true);
        var recipientUserIds = request.Envelopes.Select(e => e.RecipientUserId).Distinct().ToList();
        var activeMemberUserIds = (await _db.GroupMembers
                .AsNoTracking()
                .Where(m => m.GroupId == groupId && m.LeftAt == null && recipientUserIds.Contains(m.UserId))
                .Select(m => m.UserId)
                .ToListAsync(ct))
            .ToHashSet();

        var deliverableRecipients = (await _db.Devices
                .AsNoTracking()
                .Where(d => recipientDeviceIds.Contains(d.Id) && !d.User.IsDeleted)
                .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
                .Select(d => new { d.Id, d.UserId, d.AllowUnidentifiedFromAnyone, d.DeliveryAccessKeyHash })
                .ToListAsync(ct))
            .ToDictionary(d => (d.Id, d.UserId));

        foreach (var item in request.Envelopes)
        {
            if (string.IsNullOrWhiteSpace(item.IdempotencyKey) || item.IdempotencyKey.Length > 100)
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey ?? string.Empty, null, false, "INVALID_IDEMPOTENCY_KEY"));
                continue;
            }

            var scopedKey = ScopedKeyFor(origin, groupId, item.IdempotencyKey);

            if (existingByKey.TryGetValue(scopedKey, out var existingId))
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, existingId, Deduplicated: true));
                continue;
            }

            byte[] ciphertext;
            try
            {
                ciphertext = Convert.FromBase64String(item.CiphertextBase64);
            }
            catch (FormatException)
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, "INVALID_CIPHERTEXT_BASE64"));
                continue;
            }

            if (ciphertext.Length == 0 || ciphertext.Length > _relayOptions.MaxCiphertextBytes)
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, "INVALID_CIPHERTEXT_SIZE"));
                continue;
            }

            // SEC-75: Enforce active local group membership before device existence (keeps non-members,
            // left members, deleted users, and unknown users indistinguishable per SEC-30).
            if (!activeMemberUserIds.Contains(item.RecipientUserId))
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, "RECIPIENT_NOT_IN_GROUP"));
                continue;
            }

            if (!deliverableRecipients.TryGetValue((item.RecipientDeviceId, item.RecipientUserId), out var recipientDevice))
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, "RECIPIENT_DEVICE_NOT_FOUND"));
                continue;
            }

            if (item.Sealed)
            {
                // SEC-75: Sealed group delivery matches SealedSenderService.SendSealedGroupMessageAsync:
                // authorize via group key OR recipient AllowUnidentifiedFromAnyone OR recipient device key.
                var groupAuthorized = SenderCertCodec.VerifyRawDeliveryAccessKey(group.DeliveryAccessKeyHash, item.DeliveryAccessKeyBase64);
                var deviceAuthorized = recipientDevice.AllowUnidentifiedFromAnyone ||
                    SenderCertCodec.VerifyRawDeliveryAccessKey(recipientDevice.DeliveryAccessKeyHash, item.DeliveryAccessKeyBase64);
                if (!groupAuthorized && !deviceAuthorized)
                {
                    var keyError = string.IsNullOrWhiteSpace(item.DeliveryAccessKeyBase64)
                        ? "DELIVERY_ACCESS_KEY_REQUIRED"
                        : "DELIVERY_ACCESS_KEY_MISMATCH";
                    results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, keyError));
                    continue;
                }
            }
            else if (item.MessageType is not (2 or 3 or 4))
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, "INVALID_MESSAGE_TYPE"));
                continue;
            }

            var devUsage = PendingInboxQuota.GetOrCreate(fedUsageMap, item.RecipientDeviceId);
            var itemQuotaError = PendingInboxQuota.Check(
                devUsage,
                ciphertext.Length,
                _relayOptions,
                checkSenderSubQuota: false,
                sealedMaxCount: item.Sealed ? _sealedSender.MaxPendingSealedPerDevice : null);
            if (itemQuotaError is not null)
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, RecipientInboxFullException.DefaultCode));
                continue;
            }
            devUsage.RecordAccepted(ciphertext.Length, isIdentifiedSender: false, isSealed: item.Sealed);

            var envelope = new MessageEnvelope
            {
                Id = Guid.NewGuid(),
                SenderDeviceId = null,
                RecipientDeviceId = item.RecipientDeviceId,
                MessageType = item.Sealed ? 0 : item.MessageType,
                Sealed = item.Sealed,
                GroupId = groupId,
                Ciphertext = ciphertext,
                OriginServerDomain = item.Sealed ? null : origin,
                IdempotencyKey = scopedKey,
                CreatedAt = now,
                ExpiresAt = now.AddDays(_relayOptions.EnvelopeTtlDays),
            };

            _db.MessageEnvelopes.Add(envelope);
            toNotify.Add((item.RecipientDeviceId, envelope.Id));
            results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, envelope.Id, Deduplicated: false));
        }

        if (toNotify.Count > 0)
        {
            // FEAT-45: Bump ChatGroup.LastActivityAt atomically and monotonically when inbound
            // federated group envelopes are persisted, matching SealedSenderService.SendSealedGroupMessageAsync.
            await using var tx = _db.Database.IsRelational() && _db.Database.CurrentTransaction is null
                ? await _db.Database.BeginTransactionAsync(ct)
                : null;
            await _db.SaveChangesAsync(ct);
            if (_db.Database.IsRelational())
            {
                await _db.ChatGroups
                    .Where(g => g.Id == groupId && g.LastActivityAt < now)
                    .ExecuteUpdateAsync(s => s.SetProperty(g => g.LastActivityAt, now), ct);
            }
            else
            {
                var tracked = await _db.ChatGroups.FirstOrDefaultAsync(g => g.Id == groupId, ct);
                if (tracked is not null && tracked.LastActivityAt < now)
                {
                    tracked.LastActivityAt = now;
                    await _db.SaveChangesAsync(ct);
                }
            }
            if (tx is not null) await tx.CommitAsync(ct);
            foreach (var (deviceId, envId) in toNotify)
            {
                var notifyItem = new EnvelopeNotifyItem(deviceId, envId);
                if (deferredNotifications is not null)
                {
                    deferredNotifications.Add(notifyItem);
                }
                else if (!_notifyQueue.TryEnqueue(notifyItem))
                {
                    await _notifier.NotifyEnvelopeAvailableAsync(deviceId, envId, ct);
                }
            }
        }

        return Ok(new S2SGroupMessagesResponse(groupId, results));
    }


    // --- D-04 Option A+: Destination-Encrypted Dynamic S2S Mesh / Relay Endpoints ---

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec78_FederationRequestDtos_HaveMaxInboundCountOnAllCollections")]
    [HttpPost("routes")]
    public ActionResult<S2SRouteAnnouncementResponse> ReceiveRouteAnnouncement(
        [FromBody] S2SRouteAnnouncementRequest request)
    {
        var fed = _federation.CurrentValue;
        if (!fed.Enabled || !fed.Relay.Enabled || _routingTable is null || _peerRegistry is null)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "RELAY_DISABLED" });

        var sender = AuthenticatedOrigin;
        var senderPeer = _peerRegistry.GetEnabledPeer(sender);
        if (senderPeer is null || !senderPeer.AllowRelayTransit)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "RELAY_TRANSIT_FORBIDDEN" });

        if (_meshRateLimiters is not null &&
            !_meshRateLimiters.Routes.TryAcquire(sender, fed.Relay.EffectiveRouteRateLimitPerMinute))
        {
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "ROUTE_RATE_LIMITED" });
        }

        var routeCap = FederationInboundCaps.CheckRouteAnnouncementCaps(request.Routes);
        if (!routeCap.Ok)
            return BadRequest(new { error = routeCap.ErrorCode, message = routeCap.Message });

        var merge = _routingTable.MergeAnnouncement(request, sender);
        if (!merge.Accepted)
        {
            return merge.ErrorCode is "RELAY_DISABLED" or "RELAY_TRANSIT_FORBIDDEN" or "ANNOUNCER_MISMATCH" or "INVALID_ROUTE_SIGNATURE"
                ? StatusCode(StatusCodes.Status403Forbidden, new { error = merge.ErrorCode, message = merge.ErrorMessage })
                : BadRequest(new { error = merge.ErrorCode, message = merge.ErrorMessage });
        }

        return Ok(new S2SRouteAnnouncementResponse(merge.AcceptedRoutes, merge.RejectedRoutes));
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec72_RoguePeer_CannotReanchorExistingGroupOrInjectMembers_RelayedInner", Reason = "Open finding: SEC-75")]
    [HttpPost("relay")]
    [RequestSizeLimit(FederationRelayOptions.DefaultMaxRelayBodyBytes)]
    [EnforceBodySizeLimit(FederationRelayOptions.DefaultMaxRelayBodyBytes)]
    public async Task<ActionResult<S2SRelayResponse>> RelayEnvelopeAsync(
        [FromBody] RelayOuterEnvelope envelope,
        CancellationToken ct)
    {
        var fed = _federation.CurrentValue;
        if (!fed.Enabled || !fed.Relay.Enabled || _peerRegistry is null || _routingTable is null)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "RELAY_DISABLED" });

        var sender = AuthenticatedOrigin;
        var senderPeer = _peerRegistry.GetEnabledPeer(sender);
        if (senderPeer is null || !senderPeer.AllowRelayTransit)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "RELAY_TRANSIT_FORBIDDEN" });

        var maxRelayBytes = fed.Relay.EffectiveMaxRelayBodyBytes;
        if (Request.ContentLength is long cl && cl > maxRelayBytes)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = "RELAY_BODY_TOO_LARGE", maxBytes = maxRelayBytes });
        if (Request.Body.CanSeek && Request.Body.Length > maxRelayBytes)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = "RELAY_BODY_TOO_LARGE", maxBytes = maxRelayBytes });

        if (_meshRateLimiters is not null &&
            !_meshRateLimiters.Relay.TryAcquire(sender, fed.Relay.EffectiveRelayRateLimitPerMinute))
        {
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "RELAY_RATE_LIMITED" });
        }

        if (!FederationDomain.TryNormalize(fed.ServerDomain, out var localDomain))
            return StatusCode(StatusCodes.Status500InternalServerError, new { error = "INVALID_LOCAL_DOMAIN" });

        var relayCap = FederationInboundCaps.CheckRelayOuterCaps(envelope.VisitedDomains);
        if (!relayCap.Ok)
            return BadRequest(new { error = relayCap.ErrorCode, message = relayCap.Message });

        if (envelope.RelayId == Guid.Empty)
            return BadRequest(new { error = "INVALID_RELAY_ID" });

        if (!FederationDomain.TryNormalize(envelope.DestinationDomain, out var destDomain))
            return BadRequest(new { error = "INVALID_DESTINATION_DOMAIN" });

        var now = DateTimeOffset.UtcNow;
        var skew = TimeSpan.FromSeconds(Math.Max(0, fed.ClockSkewSeconds));
        if (envelope.ExpiresAtUtc.Add(skew) <= now)
            return BadRequest(new { error = "RELAY_EXPIRED" });

        var effectiveMaxHops = Math.Min(envelope.MaxHops, fed.Relay.EffectiveMaxHops);
        if (envelope.MaxHops < 1 || envelope.MaxHops > FederationRelayOptions.AbsoluteMaxHopsCap ||
            envelope.HopCount < 0 || envelope.HopCount > effectiveMaxHops)
        {
            return BadRequest(new { error = "RELAY_MAX_HOPS_EXCEEDED" });
        }

        var normalizedVisited = new List<string>();
        var visitedSet = new HashSet<string>(StringComparer.Ordinal);
        if (envelope.VisitedDomains is not null)
        {
            foreach (var v in envelope.VisitedDomains)
            {
                if (!FederationDomain.TryNormalize(v, out var nv))
                    return BadRequest(new { error = "INVALID_VISITED_DOMAIN" });
                if (string.Equals(nv, localDomain, StringComparison.Ordinal))
                    return Conflict(new { error = "RELAY_LOOP_DETECTED" });
                if (visitedSet.Add(nv))
                    normalizedVisited.Add(nv);
            }
        }

        if (normalizedVisited.Count > envelope.HopCount)
            return BadRequest(new { error = "INVALID_HOP_COUNT" });

        var isDestination = string.Equals(destDomain, localDomain, StringComparison.Ordinal);

        // Transit hop: check hop room and route availability BEFORE consuming RelayId in Replay cache
        // so a valid alternate path can still succeed later if this path hits a dead end.
        string? selectedNextHop = null;
        if (!isDestination)
        {
            if (envelope.HopCount >= effectiveMaxHops)
                return BadRequest(new { error = "RELAY_MAX_HOPS_EXCEEDED" });

            var exclude = new HashSet<string>(visitedSet, StringComparer.Ordinal) { localDomain, sender };

            // Prefer direct final hop when destination is an enabled direct peer with closed breaker.
            if (!exclude.Contains(destDomain) &&
                _peerRegistry.GetEnabledPeer(destDomain) is not null &&
                (_circuitBreaker is null || !_circuitBreaker.IsOpen(destDomain)))
            {
                selectedNextHop = destDomain;
            }
            else
            {
                selectedNextHop = _routingTable.SelectRelayCandidates(destDomain, exclude, maxCandidates: 1).FirstOrDefault();
            }

            if (selectedNextHop is null)
                return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "NO_RELAY_ROUTE" });
        }

        // Replay deduplication backed by relay_seen_entries (bounded TTL, purged in batches).
        var alreadySeen = await _db.RelaySeenEntries
            .AsNoTracking()
            .AnyAsync(r => r.RelayId == envelope.RelayId, ct);
        if (alreadySeen)
            return Conflict(new { error = "RELAY_REPLAY_DETECTED" });

        var maxSeenExpiry = now.AddHours(fed.Relay.EffectiveSeenEntryRetentionHours);
        var seenExpiry = envelope.ExpiresAtUtc > maxSeenExpiry ? maxSeenExpiry : envelope.ExpiresAtUtc;
        if (seenExpiry <= now) seenExpiry = now.AddMinutes(5);

        if (!isDestination)
        {
            normalizedVisited.Add(localDomain);
            var forwarded = envelope with
            {
                DestinationDomain = destDomain,
                HopCount = envelope.HopCount + 1,
                VisitedDomains = normalizedVisited,
            };

            var outboxKey = $"relay:{envelope.RelayId:N}:{localDomain}";
            if (outboxKey.Length > 128)
                outboxKey = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(outboxKey))).ToLowerInvariant();

            await using var transitTx = _db.Database.IsRelational()
                ? await _db.Database.BeginTransactionAsync(ct)
                : null;

            _db.RelaySeenEntries.Add(new RelaySeenEntry
            {
                RelayId = envelope.RelayId,
                SeenAtUtc = now,
                ExpiresAtUtc = seenExpiry,
            });
            _db.FederatedOutbox.Add(new FederatedOutboxItem
            {
                Id = Guid.NewGuid(),
                IdempotencyKey = outboxKey,
                TargetServerDomain = selectedNextHop!,
                NextHopDomain = selectedNextHop!,
                FinalDestinationDomain = destDomain,
                IsRelayEnvelope = true,
                RelayId = envelope.RelayId,
                EndpointPath = "/v1/s2s/relay",
                PayloadJson = JsonSerializer.Serialize(forwarded, RelayJsonOptions),
                AttemptCount = 0,
                NextAttemptAt = now,
                Status = FederatedOutboxWorker.StatusPending,
                CreatedAt = now,
                ExpiresAt = envelope.ExpiresAtUtc,
            });

            try
            {
                await _db.SaveChangesAsync(ct);
                if (transitTx is not null)
                    await transitTx.CommitAsync(ct);
            }
            catch (DbUpdateException ex) when (PostgresUniqueViolation.IsUniqueViolation(ex))
            {
                if (transitTx is not null)
                    await transitTx.RollbackAsync(CancellationToken.None);
                _db.ChangeTracker.Clear();
                return Conflict(new { error = "RELAY_REPLAY_DETECTED" });
            }
            catch
            {
                if (transitTx is not null)
                    await transitTx.RollbackAsync(CancellationToken.None);
                _db.ChangeTracker.Clear();
                throw;
            }

            return StatusCode(
                StatusCodes.Status202Accepted,
                new S2SRelayResponse(envelope.RelayId, "queued", NextHopDomain: selectedNextHop));
        }

        // SEC-98: Destination hop MUST authenticate & validate the inner payload BEFORE burning
        // RelayId in relay_seen_entries so a tampered packet from a rogue transit relay cannot
        // poison the ReplayId and permanently block delivery of the authentic message.
        var opened = RelayEnvelopeCrypto.OpenAndVerify(
            envelope,
            localDomain,
            _relayEncryptionKey,
            originDomain => _peerRegistry.GetEnabledPeer(originDomain)?.EffectivePublicKeyBase64,
            fed.ClockSkewSeconds,
            now);

        if (!opened.IsValid || opened.Inner is null)
            return StatusCode(opened.HttpStatusCode, new { error = opened.ErrorCode, message = opened.ErrorMessage });

        // SEC-101: Atomically claim RelayId in relay_seen_entries inside a transaction BEFORE
        // dispatching so concurrent authentic duplicates hit the unique constraint (409), and roll
        // back if inner dispatch fails so RelayId is never burned on transient/invalid inner errors.
        var inner = opened.Inner;
        await using var destTx = _db.Database.IsRelational()
            ? await _db.Database.BeginTransactionAsync(ct)
            : null;

        _db.RelaySeenEntries.Add(new RelaySeenEntry
        {
            RelayId = envelope.RelayId,
            SeenAtUtc = now,
            ExpiresAtUtc = seenExpiry,
        });

        try
        {
            await _db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException ex) when (PostgresUniqueViolation.IsUniqueViolation(ex))
        {
            if (destTx is not null)
                await destTx.RollbackAsync(CancellationToken.None);
            _db.ChangeTracker.Clear();
            return Conflict(new { error = "RELAY_REPLAY_DETECTED" });
        }
        catch
        {
            if (destTx is not null)
                await destTx.RollbackAsync(CancellationToken.None);
            _db.ChangeTracker.Clear();
            throw;
        }

        // SEC-106: Collect notifications while destTx is open and flush ONLY after commit succeeds.
        var deferredNotifications = new List<EnvelopeNotifyItem>();
        int dispatchStatus;
        string? dispatchError;
        try
        {
            (dispatchStatus, dispatchError) = await DispatchRelayedInnerAsync(inner, deferredNotifications, ct);
        }
        catch
        {
            if (destTx is not null)
                await destTx.RollbackAsync(CancellationToken.None);
            _db.ChangeTracker.Clear();
            throw;
        }

        if (dispatchStatus < 200 || dispatchStatus >= 300)
        {
            if (destTx is not null)
                await destTx.RollbackAsync(CancellationToken.None);
            _db.ChangeTracker.Clear();
            return StatusCode(dispatchStatus, new { error = dispatchError ?? "RELAY_INNER_DELIVERY_FAILED" });
        }

        if (destTx is not null)
            await destTx.CommitAsync(ct);

        foreach (var item in deferredNotifications)
        {
            if (!_notifyQueue.TryEnqueue(item))
            {
                await _notifier.NotifyEnvelopeAvailableAsync(item.RecipientDeviceId, item.EnvelopeId, ct);
            }
        }

        RelayReceiptDto? receipt = null;
        if (_federationSigner.IsConfigured &&
            !string.Equals(inner.TargetPath, RelayEnvelopeCrypto.RelayReceiptTargetPath, StringComparison.Ordinal))
        {
            receipt = RelayEnvelopeCrypto.SignReceipt(_federationSigner, envelope.RelayId, localDomain, now);
            await EnqueueReturnReceiptAsync(fed, localDomain, inner.OriginDomain, receipt, sender, ct);
        }

        return Ok(new S2SRelayResponse(envelope.RelayId, "delivered", Receipt: receipt));
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401")]
    [HttpPost("relay/receipt")]
    public ActionResult<S2SRelayReceiptResponse> ReceiveRelayReceipt(
        [FromBody] RelayReceiptDto receipt)
    {
        var fed = _federation.CurrentValue;
        if (!fed.Enabled || !fed.Relay.Enabled || _peerRegistry is null || _routingTable is null)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "RELAY_DISABLED" });

        var (ok, statusCode, errorCode) = HandleRelayReceiptCore(receipt);
        if (!ok)
            return StatusCode(statusCode, new S2SRelayReceiptResponse(receipt.RelayId, false, errorCode));

        return Ok(new S2SRelayReceiptResponse(receipt.RelayId, true));
    }

    private (bool Ok, int StatusCode, string? ErrorCode) HandleRelayReceiptCore(RelayReceiptDto receipt)
    {
        if (_peerRegistry is null || _routingTable is null)
            return (false, StatusCodes.Status403Forbidden, "RELAY_DISABLED");

        if (receipt.RelayId == Guid.Empty)
            return (false, StatusCodes.Status400BadRequest, "INVALID_RELAY_ID");

        if (!FederationDomain.TryNormalize(receipt.DestinationDomain, out var destDomain))
            return (false, StatusCodes.Status400BadRequest, "INVALID_DESTINATION_DOMAIN");

        var destPeer = _peerRegistry.GetEnabledPeer(destDomain);
        if (destPeer is null || string.IsNullOrWhiteSpace(destPeer.EffectivePublicKeyBase64))
            return (false, StatusCodes.Status403Forbidden, "DESTINATION_NOT_TRUSTED");

        if (!RelayEnvelopeCrypto.VerifyReceipt(receipt, destPeer.EffectivePublicKeyBase64, _federation.CurrentValue.ClockSkewSeconds))
            return (false, StatusCodes.Status403Forbidden, "INVALID_RECEIPT_SIGNATURE");

        _routingTable.RecordRelayReceipt(receipt.RelayId, destDomain);
        return (true, StatusCodes.Status200OK, null);
    }

    private async Task<(int StatusCode, string? Error)> DispatchRelayedInnerAsync(
        RelayInnerEnvelope inner,
        List<EnvelopeNotifyItem> deferredNotifications,
        CancellationToken ct)
    {
        if (string.Equals(inner.TargetPath, "/v1/s2s/messages", StringComparison.Ordinal))
        {
            S2SDeliverMessageRequest? req;
            try
            {
                req = JsonSerializer.Deserialize<S2SDeliverMessageRequest>(inner.PayloadJson, RelayJsonOptions);
            }
            catch (JsonException)
            {
                return (StatusCodes.Status400BadRequest, "INVALID_INNER_PAYLOAD");
            }
            if (req is null) return (StatusCodes.Status400BadRequest, "INVALID_INNER_PAYLOAD");
            var res = await DeliverMessageCoreAsync(inner.OriginDomain, req, req.IdempotencyKey, ct, deferredNotifications);
            return ExtractActionStatus(res.Result);
        }

        if (string.Equals(inner.TargetPath, RelayEnvelopeCrypto.RelayReceiptTargetPath, StringComparison.Ordinal))
        {
            RelayReceiptDto? receipt;
            try
            {
                receipt = JsonSerializer.Deserialize<RelayReceiptDto>(inner.PayloadJson, RelayJsonOptions);
            }
            catch (JsonException)
            {
                return (StatusCodes.Status400BadRequest, "INVALID_RECEIPT_PAYLOAD");
            }
            if (receipt is null) return (StatusCodes.Status400BadRequest, "INVALID_RECEIPT_PAYLOAD");
            var (ok, statusCode, errorCode) = HandleRelayReceiptCore(receipt);
            return (statusCode, ok ? null : errorCode);
        }

        const string groupPrefix = "/v1/s2s/groups/";
        const int guidLen = 36;
        const string messagesSuffix = "/messages";
        const string syncSuffix = "/sync";
        if (inner.TargetPath.StartsWith(groupPrefix, StringComparison.Ordinal) &&
            inner.TargetPath.Length >= groupPrefix.Length + guidLen &&
            Guid.TryParseExact(inner.TargetPath.AsSpan(groupPrefix.Length, guidLen), "D", out var groupId))
        {
            if (inner.TargetPath.Length == groupPrefix.Length + guidLen + messagesSuffix.Length &&
                inner.TargetPath.EndsWith(messagesSuffix, StringComparison.Ordinal))
            {
                S2SGroupMessagesRequest? req;
                try
                {
                    req = JsonSerializer.Deserialize<S2SGroupMessagesRequest>(inner.PayloadJson, RelayJsonOptions);
                }
                catch (JsonException)
                {
                    return (StatusCodes.Status400BadRequest, "INVALID_INNER_PAYLOAD");
                }
                if (req is null) return (StatusCodes.Status400BadRequest, "INVALID_INNER_PAYLOAD");
                var res = await DeliverGroupMessagesCoreAsync(inner.OriginDomain, groupId, req, ct, deferredNotifications);
                return ExtractActionStatus(res.Result);
            }
            if (inner.TargetPath.Length == groupPrefix.Length + guidLen + syncSuffix.Length &&
                inner.TargetPath.EndsWith(syncSuffix, StringComparison.Ordinal))
            {
                S2SGroupSyncRequest? req;
                try
                {
                    req = JsonSerializer.Deserialize<S2SGroupSyncRequest>(inner.PayloadJson, RelayJsonOptions);
                }
                catch (JsonException)
                {
                    return (StatusCodes.Status400BadRequest, "INVALID_INNER_PAYLOAD");
                }
                if (req is null) return (StatusCodes.Status400BadRequest, "INVALID_INNER_PAYLOAD");
                var res = await SyncGroupCoreAsync(inner.OriginDomain, groupId, req, ct);
                return ExtractActionStatus(res.Result);
            }
        }

        return (StatusCodes.Status403Forbidden, "RELAY_TARGET_PATH_FORBIDDEN");
    }

    private static (int StatusCode, string? Error) ExtractActionStatus(ActionResult? result)
    {
        if (result is ObjectResult obj)
        {
            var code = obj.StatusCode ?? StatusCodes.Status200OK;
            if (code < 400) return (code, null);
            if (obj.Value is not null)
            {
                var errProp = obj.Value.GetType().GetProperty("error");
                if (errProp?.GetValue(obj.Value) is string errStr)
                    return (code, errStr);
            }
            return (code, obj.Value?.ToString());
        }
        if (result is StatusCodeResult sc)
            return (sc.StatusCode, sc.StatusCode >= 400 ? $"HTTP {sc.StatusCode}" : null);
        return (StatusCodes.Status200OK, null);
    }

    private async Task EnqueueReturnReceiptAsync(
        FederationOptions fed,
        string localDomain,
        string originDomain,
        RelayReceiptDto receipt,
        string immediateSender,
        CancellationToken ct)
    {
        if (_peerRegistry is null || _routingTable is null) return;
        // Single-hop sender already received the signed receipt synchronously in S2SRelayResponse.
        if (string.Equals(immediateSender, originDomain, StringComparison.Ordinal)) return;
        var originPeer = _peerRegistry.GetEnabledPeer(originDomain);
        if (originPeer is null) return;

        var now = DateTimeOffset.UtcNow;
        var receiptJson = JsonSerializer.Serialize(receipt, RelayJsonOptions);
        var returnKey = $"relay-rcpt:{receipt.RelayId:N}";

        // When origin has a relay encryption key and we know a transit peer (e.g. the previous hop),
        // queue a destination-encrypted receipt back through the mesh (no direct leak if origin is firewalled).
        if (!string.IsNullOrWhiteSpace(originPeer.RelayEncryptionPublicKey))
        {
            var nextHop = _peerRegistry.GetEnabledPeer(immediateSender)?.AllowRelayTransit == true
                ? immediateSender
                : _routingTable.SelectRelayCandidates(originDomain, maxCandidates: 1).FirstOrDefault();

            if (nextHop is not null)
            {
                var sealedReceipt = RelayEnvelopeCrypto.Seal(
                    originSigner: _federationSigner,
                    originDomain: localDomain,
                    destinationDomain: originDomain,
                    destinationRelayEncryptionPublicKeyBase64: originPeer.RelayEncryptionPublicKey,
                    targetPath: RelayEnvelopeCrypto.RelayReceiptTargetPath,
                    payloadJson: receiptJson,
                    maxHops: fed.Relay.EffectiveMaxHops,
                    ttl: TimeSpan.FromSeconds(Math.Min(fed.Relay.EffectiveEnvelopeTtlSeconds, 600)));

                _db.FederatedOutbox.Add(new FederatedOutboxItem
                {
                    Id = Guid.NewGuid(),
                    IdempotencyKey = returnKey,
                    TargetServerDomain = nextHop,
                    NextHopDomain = nextHop,
                    FinalDestinationDomain = originDomain,
                    IsRelayEnvelope = true,
                    RelayId = sealedReceipt.RelayId,
                    EndpointPath = "/v1/s2s/relay",
                    PayloadJson = JsonSerializer.Serialize(sealedReceipt, RelayJsonOptions),
                    AttemptCount = 0,
                    NextAttemptAt = now,
                    Status = FederatedOutboxWorker.StatusPending,
                    CreatedAt = now,
                    ExpiresAt = sealedReceipt.ExpiresAtUtc,
                });
                await _db.SaveChangesAsync(ct);
            }
        }
    }

    private FederationServerInfoDto BuildServerInfo(FederationOptions fed)
    {
        var serverId = ServerInfoController.ResolveServerId(_serverInfo.ServerId, _ktSigner.PublicKey);
        var caPins = (_serverInfo.CaPins ?? [])
            .Where(p => !string.IsNullOrWhiteSpace(p))
            .Take(8)
            .ToList();
        var validWitnesses = (_ktOptions.Witnesses ?? [])
            .Where(w => !string.IsNullOrWhiteSpace(w.Id) && !string.IsNullOrWhiteSpace(w.PublicKey))
            .Select(w => new FederationWitnessDto(w.Id.Trim(), w.PublicKey.Trim()))
            .Take(16)
            .ToList();
        var witnessQuorum = Math.Clamp(_ktOptions.WitnessQuorum ?? validWitnesses.Count, 0, validWitnesses.Count);
        var domain = FederationDomain.TryNormalize(fed.ServerDomain, out var d) ? d : string.Empty;

        return new FederationServerInfoDto(
            ProtocolVersion: 1,
            Enabled: fed.Enabled,
            ServerDomain: domain,
            ServerId: serverId,
            FederationPublicKey: _federationSigner.IsConfigured ? Convert.ToBase64String(_federationSigner.PublicKey) : string.Empty,
            KtPublicKey: Convert.ToBase64String(_ktSigner.PublicKey),
            SenderCertPublicKey: _sealedSender.Enabled && _senderCertSigner.PublicKey.Length > 0
                ? Convert.ToBase64String(_senderCertSigner.PublicKey)
                : null,
            LibSignalTrustRootPublicKey: _sealedSender.Enabled && _senderCertSigner.LibSignalTrustRootPublicKey.Length > 0
                ? Convert.ToBase64String(_senderCertSigner.LibSignalTrustRootPublicKey)
                : null,
            KtWitnesses: validWitnesses,
            KtWitnessQuorum: witnessQuorum,
            CaPins: caPins,
            RelayEncryptionPublicKey: fed.Enabled && _relayEncryptionKey.IsConfigured ? Convert.ToBase64String(_relayEncryptionKey.PublicKey) : null);
    }

    // --- PIR Private Online Status S2S (called by peer servers' /v1/federation/status/* proxy) ---
    // Authenticated by the class-level S2SAuthFilter (Ed25519 peer request signature + timestamp + nonce),
    // exactly like every other /v1/s2s/* action on this controller.

    [EnableRateLimiting("pir-status-s2s")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "PirFederation_ProxyAndS2S_RejectUnauthenticatedAndUnsignedRequests")]
    [HttpGet("status/meta")]
    public async Task<IActionResult> GetPirStatusMetaAsync(
        [FromServices] IOptionsMonitor<PirStatusOptions> pirOptions,
        [FromServices] IPirSidecarClient pirSidecar,
        CancellationToken ct = default)
    {
        if (!pirOptions.CurrentValue.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "PIR_STATUS_DISABLED" });
        try
        {
            var meta = await pirSidecar.GetMetaAsync(ct);
            return Ok(meta);
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "PIR_SIDECAR_UNAVAILABLE" });
        }
    }

    public sealed record S2SPirQueryRequest(string QueryBase64);

    [EnableRateLimiting("pir-status-s2s")]
    [RequestSizeLimit(768 * 1024)]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "PirFederation_ProxyAndS2S_RejectUnauthenticatedAndUnsignedRequests")]
    [HttpPost("status/query")]
    public async Task<IActionResult> QueryPirStatusAsync(
        [FromBody] S2SPirQueryRequest? body,
        [FromServices] IOptionsMonitor<PirStatusOptions> pirOptions,
        [FromServices] IPirSidecarClient pirSidecar,
        CancellationToken ct = default)
    {
        var opts = pirOptions.CurrentValue;
        if (!opts.Enabled)
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "PIR_STATUS_DISABLED" });
        if (body is null || string.IsNullOrWhiteSpace(body.QueryBase64))
            return BadRequest(new { error = "EMPTY_QUERY" });

        byte[] queryBytes;
        try { queryBytes = Convert.FromBase64String(body.QueryBase64); }
        catch (FormatException) { return BadRequest(new { error = "INVALID_QUERY_BASE64" }); }

        if (queryBytes.Length == 0)
            return BadRequest(new { error = "EMPTY_QUERY" });
        if (queryBytes.Length > opts.MaxQueryBytes)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = "QUERY_TOO_LARGE" });

        try
        {
            var responseBytes = await pirSidecar.QueryAsync(queryBytes, ct);
            return Ok(new { responseBase64 = Convert.ToBase64String(responseBytes) });
        }
        catch (ArgumentException)
        {
            return BadRequest(new { error = "INVALID_QUERY" });
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "PIR_SIDECAR_UNAVAILABLE" });
        }
    }
}
