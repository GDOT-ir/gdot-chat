using System.Security.Cryptography;
using System.Text;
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
using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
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
        IdentityClock? identityClock = null)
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
        _identityClock = identityClock ?? IdentityClock.System;
    }

    private string AuthenticatedOrigin =>
        (string)HttpContext.Items[S2SAuthFilter.OriginDomainItemKey]!;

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

    [HttpGet("users/{userId:guid}/prekeys")]
    public async Task<ActionResult<S2SPreKeyBundlesResponse>> GetPreKeysAsync(
        Guid userId,
        CancellationToken ct)
    {
        var userExists = await _db.Users.AnyAsync(u => u.Id == userId, ct);
        if (!userExists)
            return NotFound(new { error = "USER_NOT_FOUND" });

        var devices = await _db.Devices
            .Where(d => d.UserId == userId)
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
            .OrderBy(d => d.CreatedAt)
            .ToListAsync(ct);

        var callerKey = $"s2s:{AuthenticatedOrigin}";
        var bundles = new List<PreKeyBundleDto>(devices.Count);
        foreach (var dev in devices)
        {
            if (!_preKeyRateLimiter.TryAcquire(callerKey, userId, dev.Id))
                return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "PREKEY_RATE_LIMITED" });

            var bundle = await _deviceService.GetPreKeyBundleAsync(userId, dev.Id, ct);
            bundles.Add(bundle);
        }

        var domain = FederationDomain.TryNormalize(_federation.CurrentValue.ServerDomain, out var d) ? d : string.Empty;
        return Ok(new S2SPreKeyBundlesResponse(userId, domain, bundles));
    }

    [HttpPost("messages")]
    public async Task<ActionResult<S2SDeliverMessageResponse>> DeliverMessageAsync(
        [FromBody] S2SDeliverMessageRequest request,
        CancellationToken ct)
    {
        var origin = AuthenticatedOrigin;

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
            : Request.Headers[S2SHeaders.IdempotencyKey].FirstOrDefault()?.Trim();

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
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
            .FirstOrDefaultAsync(d => d.Id == request.RecipientDeviceId && d.UserId == request.RecipientUserId, ct);
        if (recipient is null)
            return NotFound(new { error = "RECIPIENT_DEVICE_NOT_FOUND" });

        if (request.Sealed)
        {
            // Enforce contacts-only delivery access key when recipient does not allow unidentified from anyone
            if (!recipient.AllowUnidentifiedFromAnyone)
            {
                if (recipient.DeliveryAccessKeyHash is null || string.IsNullOrWhiteSpace(request.DeliveryAccessKeyBase64))
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "DELIVERY_ACCESS_KEY_REQUIRED" });

                byte[] providedKey;
                try
                {
                    providedKey = Convert.FromBase64String(request.DeliveryAccessKeyBase64);
                }
                catch (FormatException)
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "INVALID_DELIVERY_ACCESS_KEY" });
                }

                var prefix = Encoding.UTF8.GetBytes("gdot/delivery-key/v1");
                var buf = new byte[prefix.Length + providedKey.Length];
                Buffer.BlockCopy(prefix, 0, buf, 0, prefix.Length);
                Buffer.BlockCopy(providedKey, 0, buf, prefix.Length, providedKey.Length);
                var computed = SHA256.HashData(buf);
                if (!CryptographicOperations.FixedTimeEquals(computed, recipient.DeliveryAccessKeyHash))
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "DELIVERY_ACCESS_KEY_MISMATCH" });
            }
        }
        else if (request.MessageType is not (2 or 3 or 4))
        {
            return BadRequest(new { error = "INVALID_MESSAGE_TYPE" });
        }

        var now = DateTimeOffset.UtcNow;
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

        if (!_notifyQueue.TryEnqueue(new EnvelopeNotifyItem(recipient.Id, envelope.Id)))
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

        using var ms = new MemoryStream();
        try
        {
            if (chunk is int singleIdx)
            {
                await _attachmentStorage.GetChunkAsync(attachmentId, singleIdx, ms, ct);
            }
            else
            {
                for (var i = 0; i < attachment.ChunkCount; i++)
                {
                    await _attachmentStorage.GetChunkAsync(attachmentId, i, ms, ct);
                }
            }
        }
        catch (FileNotFoundException)
        {
            return NotFound(new { error = "ATTACHMENT_BLOB_NOT_FOUND" });
        }

        return File(ms.ToArray(), "application/octet-stream");
    }

    // --- Round 9 Phase 9b: Home-Server Anchored Federated Groups ---

    /// <summary>
    /// Registers or updates federated group routes, local shadow group metadata, and signed
    /// membership ops synced from the group's home server.
    /// </summary>
    [HttpPost("groups/{groupId:guid}/sync")]
    public async Task<ActionResult<S2SGroupSyncResponse>> SyncGroupAsync(
        Guid groupId,
        [FromBody] S2SGroupSyncRequest request,
        CancellationToken ct)
    {
        if (request.GroupId != Guid.Empty && request.GroupId != groupId)
            return BadRequest(new { error = "GROUP_ID_MISMATCH" });

        var origin = HttpContext.Items[S2SAuthFilter.OriginDomainItemKey] as string;
        if (string.IsNullOrWhiteSpace(origin))
            return Unauthorized(new { error = "MISSING_S2S_ORIGIN" });

        if (!FederationDomain.TryNormalize(request.HomeServerDomain, out var homeDomain))
            return BadRequest(new { error = "INVALID_HOME_SERVER_DOMAIN" });

        if (!string.Equals(origin, homeDomain, StringComparison.Ordinal))
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "ONLY_HOME_SERVER_MAY_SYNC_GROUP" });

        byte[]? metadata = null;
        if (!string.IsNullOrWhiteSpace(request.EncryptedMetadataBase64))
        {
            try { metadata = Convert.FromBase64String(request.EncryptedMetadataBase64); }
            catch (FormatException) { return BadRequest(new { error = "INVALID_METADATA_BASE64" }); }
        }

        var now = DateTimeOffset.UtcNow;
        var ownDomain = FederationDomain.TryNormalize(_federation.CurrentValue.ServerDomain, out var d) ? d : string.Empty;

        // 1. Upsert FederatedGroupRoute entries for all members
        var existingRoutes = await _db.FederatedGroupRoutes
            .Where(r => r.GroupId == groupId)
            .ToListAsync(ct);

        var syncedRoutes = 0;
        var localMemberIds = new List<(Guid UserId, string Role)>();
        foreach (var member in request.Members)
        {
            if (!FederationDomain.TryNormalize(member.ServerDomain, out var memberDomain))
                return BadRequest(new { error = $"INVALID_MEMBER_DOMAIN:{member.ServerDomain}" });

            var role = string.Equals(member.Role, "admin", StringComparison.OrdinalIgnoreCase) ? "admin" : "member";
            var existing = existingRoutes.FirstOrDefault(r =>
                r.RemoteUserId == member.UserId &&
                string.Equals(r.RemoteServerDomain, memberDomain, StringComparison.Ordinal));

            if (existing is null)
            {
                _db.FederatedGroupRoutes.Add(new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    HomeServerDomain = homeDomain,
                    RemoteUserId = member.UserId,
                    RemoteServerDomain = memberDomain,
                    Role = role,
                    JoinedAt = now,
                    LeftAt = member.Active ? null : now,
                });
            }
            else
            {
                existing.HomeServerDomain = homeDomain;
                existing.Role = role;
                existing.LeftAt = member.Active ? null : (existing.LeftAt ?? now);
            }
            syncedRoutes++;

            if (member.Active && string.Equals(memberDomain, ownDomain, StringComparison.Ordinal))
                localMemberIds.Add((member.UserId, role));
        }

        // 2. Ensure a local ChatGroup shadow row exists if any local users belong to this group
        var existingLocalUsers = localMemberIds.Count > 0
            ? await _db.Users
                .AsNoTracking()
                .Where(u => localMemberIds.Select(m => m.UserId).Contains(u.Id))
                .Select(u => u.Id)
                .ToListAsync(ct)
            : new List<Guid>();

        var groupRow = await _db.ChatGroups.FirstOrDefaultAsync(g => g.Id == groupId, ct);
        if (groupRow is null && existingLocalUsers.Count > 0)
        {
            groupRow = new ChatGroup
            {
                Id = groupId,
                EncryptedMetadata = metadata,
                CreatedByUserId = existingLocalUsers[0],
                CreatedAt = now,
                LastActivityAt = now,
            };
            _db.ChatGroups.Add(groupRow);
        }
        else if (groupRow is not null && metadata is not null)
        {
            groupRow.EncryptedMetadata = metadata;
            groupRow.LastActivityAt = now;
        }

        if (groupRow is not null && existingLocalUsers.Count > 0)
        {
            var existingLocalMembers = await _db.GroupMembers
                .Where(m => m.GroupId == groupId)
                .ToListAsync(ct);

            foreach (var uid in existingLocalUsers)
            {
                var roleStr = localMemberIds.First(m => m.UserId == uid).Role;
                var roleEnum = roleStr == "admin" ? GroupMemberRole.Admin : GroupMemberRole.Member;
                var gm = existingLocalMembers.FirstOrDefault(m => m.UserId == uid);
                if (gm is null)
                {
                    _db.GroupMembers.Add(new GroupMember
                    {
                        GroupId = groupId,
                        UserId = uid,
                        Role = roleEnum,
                        JoinedAt = now,
                    });
                }
                else
                {
                    gm.Role = roleEnum;
                    gm.LeftAt = null;
                }
            }
        }

        // 3. Persist signed membership ops idempotently by (GroupId, Epoch)
        var syncedOps = 0;
        if (groupRow is not null && request.Ops.Count > 0)
        {
            var existingEpochs = (await _db.GroupMembershipOps
                .AsNoTracking()
                .Where(o => o.GroupId == groupId)
                .Select(o => o.Epoch)
                .ToListAsync(ct))
                .ToHashSet();

            foreach (var op in request.Ops.OrderBy(o => o.Epoch))
            {
                if (existingEpochs.Contains(op.Epoch))
                    continue;

                byte[] bodyBytes;
                byte[] sigBytes;
                try
                {
                    bodyBytes = Convert.FromBase64String(op.BodyBase64);
                    sigBytes = Convert.FromBase64String(op.SignatureBase64);
                    var decoded = GroupMembershipCodec.Decode(bodyBytes);
                    if (decoded.GroupId != groupId || decoded.Epoch != op.Epoch)
                        return BadRequest(new { error = $"INVALID_MEMBERSHIP_OP_EPOCH:{op.Epoch}" });
                }
                catch (Exception)
                {
                    return BadRequest(new { error = $"MALFORMED_MEMBERSHIP_OP:{op.Epoch}" });
                }

                if (sigBytes.Length != 64)
                    return BadRequest(new { error = $"INVALID_OP_SIGNATURE_LENGTH:{op.Epoch}" });

                _db.GroupMembershipOps.Add(new GroupMembershipOpRecord
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    Epoch = op.Epoch,
                    Body = bodyBytes,
                    Signature = sigBytes,
                    SignerUserId = op.SignerUserId,
                    SignerDeviceId = op.SignerDeviceId,
                    CreatedAt = op.CreatedAt == default ? now : op.CreatedAt,
                });
                existingEpochs.Add(op.Epoch);
                syncedOps++;
            }
        }

        await _db.SaveChangesAsync(ct);
        return Ok(new S2SGroupSyncResponse(groupId, syncedRoutes, syncedOps));
    }

    /// <summary>
    /// Serves signed group membership ops from the group's home server to participating peer servers.
    /// </summary>
    [HttpGet("groups/{groupId:guid}/ops")]
    public async Task<ActionResult<S2SGroupOpsResponse>> GetGroupOpsAsync(
        Guid groupId,
        [FromQuery] int afterEpoch = 0,
        CancellationToken ct = default)
    {
        var origin = HttpContext.Items[S2SAuthFilter.OriginDomainItemKey] as string;
        if (string.IsNullOrWhiteSpace(origin))
            return Unauthorized(new { error = "MISSING_S2S_ORIGIN" });

        var routes = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .Where(r => r.GroupId == groupId)
            .ToListAsync(ct);

        if (routes.Count == 0)
            return NotFound(new { error = "FEDERATED_GROUP_NOT_FOUND" });

        var peerParticipates = routes.Any(r =>
            r.LeftAt == null &&
            (string.Equals(r.RemoteServerDomain, origin, StringComparison.Ordinal) ||
             string.Equals(r.HomeServerDomain, origin, StringComparison.Ordinal)));

        if (!peerParticipates)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "PEER_NOT_IN_GROUP" });

        var ops = await _db.GroupMembershipOps
            .AsNoTracking()
            .Where(o => o.GroupId == groupId && o.Epoch > afterEpoch)
            .OrderBy(o => o.Epoch)
            .ToListAsync(ct);

        var homeDomain = routes[0].HomeServerDomain;
        var memberDtos = routes
            .Select(r => new FederatedGroupMemberRouteDto(r.RemoteUserId, r.RemoteServerDomain, r.Role, r.LeftAt == null))
            .ToList();
        var opDtos = ops
            .Select(o => new FederatedGroupOpDto(
                o.Epoch,
                Convert.ToBase64String(o.Body),
                Convert.ToBase64String(o.Signature),
                o.SignerUserId,
                o.SignerDeviceId,
                o.CreatedAt))
            .ToList();

        return Ok(new S2SGroupOpsResponse(groupId, homeDomain, memberDtos, opDtos));
    }

    /// <summary>
    /// Receives a batched <c>O(servers)</c> set of encrypted group message envelopes from an
    /// allow-listed peer server, deduplicates by idempotency key, persists them with <c>GroupId</c>
    /// and <c>OriginServerDomain</c>, and notifies local recipient devices via SignalR.
    /// </summary>
    [HttpPost("groups/{groupId:guid}/messages")]
    public async Task<ActionResult<S2SGroupMessagesResponse>> DeliverGroupMessagesAsync(
        Guid groupId,
        [FromBody] S2SGroupMessagesRequest request,
        CancellationToken ct)
    {
        var origin = HttpContext.Items[S2SAuthFilter.OriginDomainItemKey] as string;
        if (string.IsNullOrWhiteSpace(origin))
            return Unauthorized(new { error = "MISSING_S2S_ORIGIN" });

        if (!FederationDomain.TryNormalize(request.OriginServerDomain, out var reqOrigin) ||
            !string.Equals(origin, reqOrigin, StringComparison.Ordinal))
        {
            return BadRequest(new { error = "ORIGIN_DOMAIN_MISMATCH" });
        }

        if (request.Envelopes is null || request.Envelopes.Count == 0)
            return BadRequest(new { error = "EMPTY_ENVELOPE_BATCH" });

        var routeExists = await _db.FederatedGroupRoutes
            .AsNoTracking()
            .AnyAsync(r => r.GroupId == groupId && r.LeftAt == null &&
                (r.RemoteServerDomain == origin || r.HomeServerDomain == origin), ct);

        if (!routeExists)
            return StatusCode(StatusCodes.Status403Forbidden, new { error = "GROUP_ROUTE_NOT_AUTHORIZED" });

        var groupExistsLocally = await _db.ChatGroups.AsNoTracking().AnyAsync(g => g.Id == groupId, ct);
        var now = DateTimeOffset.UtcNow;
        var results = new List<S2SGroupMessageResultDto>(request.Envelopes.Count);
        var toNotify = new List<(Guid DeviceId, Guid EnvelopeId)>();

        foreach (var item in request.Envelopes)
        {
            if (string.IsNullOrWhiteSpace(item.IdempotencyKey) || item.IdempotencyKey.Length > 100)
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey ?? string.Empty, null, false, "INVALID_IDEMPOTENCY_KEY"));
                continue;
            }

            var scopedKey = $"{origin}:grp:{groupId:N}:{item.IdempotencyKey.Trim()}";
            if (scopedKey.Length > 128)
                scopedKey = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(scopedKey))).ToLowerInvariant();

            var existing = await _db.MessageEnvelopes
                .AsNoTracking()
                .Where(e => e.IdempotencyKey == scopedKey)
                .Select(e => new { e.Id })
                .FirstOrDefaultAsync(ct);

            if (existing is not null)
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, existing.Id, Deduplicated: true));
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

            var recipient = await _db.Devices
                .AsNoTracking()
                .Where(d => d.Id == item.RecipientDeviceId && d.UserId == item.RecipientUserId)
                .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
                .Select(d => new { d.Id })
                .FirstOrDefaultAsync(ct);

            if (recipient is null)
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, "RECIPIENT_DEVICE_NOT_FOUND"));
                continue;
            }

            if (!item.Sealed && item.MessageType is not (2 or 3 or 4))
            {
                results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, null, false, "INVALID_MESSAGE_TYPE"));
                continue;
            }

            var envelope = new MessageEnvelope
            {
                Id = Guid.NewGuid(),
                SenderDeviceId = null,
                RecipientDeviceId = recipient.Id,
                MessageType = item.Sealed ? 0 : item.MessageType,
                Sealed = item.Sealed,
                GroupId = groupExistsLocally ? groupId : null,
                Ciphertext = ciphertext,
                OriginServerDomain = item.Sealed ? null : origin,
                IdempotencyKey = scopedKey,
                CreatedAt = now,
                ExpiresAt = now.AddDays(_relayOptions.EnvelopeTtlDays),
            };

            _db.MessageEnvelopes.Add(envelope);
            toNotify.Add((recipient.Id, envelope.Id));
            results.Add(new S2SGroupMessageResultDto(item.IdempotencyKey, envelope.Id, Deduplicated: false));
        }

        if (toNotify.Count > 0)
        {
            await _db.SaveChangesAsync(ct);
            foreach (var (deviceId, envId) in toNotify)
            {
                if (!_notifyQueue.TryEnqueue(new EnvelopeNotifyItem(deviceId, envId)))
                {
                    await _notifier.NotifyEnvelopeAvailableAsync(deviceId, envId, ct);
                }
            }
        }

        return Ok(new S2SGroupMessagesResponse(groupId, results));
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
            CaPins: caPins);
    }
}
