using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Mapping;
using GdotChat.Application.Options;
using GdotChat.Application.SealedSender;
using GdotChat.Application.Security;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

public sealed class SealedSenderService : ISealedSenderService
{
    private readonly DbContext _db;
    private readonly ISenderCertSigner _certSigner;
    private readonly IKtSigner _ktSigner;
    private readonly IMessageNotifier _notifier;
    private readonly IEnvelopeNotifyQueue _notifyQueue;
    private readonly ISealedRecipientRateLimiter _recipientLimiter;
    private readonly RelayOptions _relayOptions;
    private readonly SealedSenderOptions _sealedOptions;
    private readonly ServerInfoOptions _serverInfoOptions;
    private readonly IdentityClock _clock;
    private readonly IGroupDeliveryAccessPropagator? _deliveryAccessPropagator;
    private readonly ILogger<SealedSenderService> _logger;

    public SealedSenderService(
        DbContext db,
        ISenderCertSigner certSigner,
        IKtSigner ktSigner,
        IMessageNotifier notifier,
        IEnvelopeNotifyQueue notifyQueue,
        ISealedRecipientRateLimiter recipientLimiter,
        IOptions<RelayOptions> relayOptions,
        IOptions<SealedSenderOptions> sealedOptions,
        IOptions<ServerInfoOptions> serverInfoOptions,
        ILogger<SealedSenderService> logger,
        IdentityClock? clock = null,
        IGroupDeliveryAccessPropagator? deliveryAccessPropagator = null)
    {
        _db = db;
        _certSigner = certSigner;
        _ktSigner = ktSigner;
        _notifier = notifier;
        _notifyQueue = notifyQueue;
        _recipientLimiter = recipientLimiter;
        _relayOptions = relayOptions.Value;
        _sealedOptions = sealedOptions.Value;
        _serverInfoOptions = serverInfoOptions.Value;
        _clock = clock ?? IdentityClock.System;
        _deliveryAccessPropagator = deliveryAccessPropagator;
        _logger = logger;
    }

    public async Task<SenderCertificateDto> IssueCertificateAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        CancellationToken ct = default)
    {
        var now = _clock.UtcNow;
        var device = await _db.Set<Device>()
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(now))
            .FirstOrDefaultAsync(d => d.Id == callerDeviceId && d.UserId == callerUserId, ct)
            ?? throw new ForbiddenDeviceException();

        var latestListVersion = await _db.Set<StoredDeviceList>()
            .Where(l => l.UserId == callerUserId)
            .OrderByDescending(l => l.Version)
            .Select(l => (long?)l.Version)
            .FirstOrDefaultAsync(ct) ?? (device.AddedInVersion ?? 0L);

        var serverId = ResolveServerId(_serverInfoOptions.ServerId, _ktSigner.PublicKey);
        var ttlHours = Math.Clamp(_sealedOptions.CertTtlHours, 1, 72);
        var issuedAt = now;
        var expiresAt = now.AddHours(ttlHours);

        var cert = SenderCertCodec.Issue(
            _certSigner,
            serverId,
            callerUserId,
            callerDeviceId,
            device.IdentityKeyPublic,
            latestListVersion,
            issuedAt.ToUnixTimeMilliseconds(),
            expiresAt.ToUnixTimeMilliseconds());

        var libSignalCert = _certSigner.IssueLibSignalSenderCertificate(
            senderUuid: callerDeviceId,
            senderDeviceId: 1,
            senderIdentityPublicKey: device.IdentityKeyPublic,
            expiresAtUnixMs: expiresAt.ToUnixTimeMilliseconds(),
            senderE164: callerUserId.ToString("D"));

        return new SenderCertificateDto(
            Convert.ToBase64String(cert),
            issuedAt,
            expiresAt,
            serverId,
            Convert.ToBase64String(libSignalCert));
    }

    public async Task UpdateDeviceDeliveryAccessAsync(
        Guid callerDeviceId,
        UpdateDeliveryAccessRequest request,
        CancellationToken ct = default)
    {
        var device = await _db.Set<Device>()
            .FirstOrDefaultAsync(d => d.Id == callerDeviceId, ct)
            ?? throw new DeviceNotFoundException();

        if (request.DeliveryAccessKeyHashBase64 is not null)
        {
            if (request.DeliveryAccessKeyHashBase64.Length == 0)
            {
                device.DeliveryAccessKeyHash = null;
            }
            else
            {
                byte[] hash;
                try { hash = DtoMapper.FromBase64(request.DeliveryAccessKeyHashBase64); }
                catch (FormatException)
                {
                    throw new InvalidMessageRequestException("DeliveryAccessKeyHashBase64 is not valid Base64");
                }
                if (hash.Length != 32)
                    throw new InvalidMessageRequestException("DeliveryAccessKeyHash must be 32 bytes (SHA-256)");
                device.DeliveryAccessKeyHash = hash;
            }
        }

        device.AllowUnidentifiedFromAnyone = request.AllowUnidentifiedFromAnyone;
        device.SealedSenderSupported = request.SealedSenderSupported;
        await _db.SaveChangesAsync(ct);
    }

    public async Task<DeliveryAccessStatusDto> GetDeviceDeliveryAccessAsync(
        Guid callerDeviceId,
        CancellationToken ct = default)
    {
        var device = await _db.Set<Device>()
            .AsNoTracking()
            .FirstOrDefaultAsync(d => d.Id == callerDeviceId, ct)
            ?? throw new DeviceNotFoundException();

        return new DeliveryAccessStatusDto(
            device.SealedSenderSupported,
            device.AllowUnidentifiedFromAnyone,
            device.DeliveryAccessKeyHash is { Length: 32 });
    }

    public async Task<IReadOnlyList<DeviceSealedCapabilityDto>> GetUserSealedCapabilitiesAsync(
        Guid targetUserId,
        CancellationToken ct = default)
    {
        var now = _clock.UtcNow;
        var rows = await _db.Set<Device>()
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(now))
            .Where(d => d.UserId == targetUserId && !d.User.IsDeleted)
            .Select(d => new DeviceSealedCapabilityDto(
                d.Id,
                d.SealedSenderSupported,
                d.AllowUnidentifiedFromAnyone))
            .ToListAsync(ct);
        return rows;
    }

    public async Task UpdateGroupDeliveryAccessAsync(
        Guid callerUserId,
        Guid groupId,
        UpdateGroupDeliveryAccessRequest request,
        CancellationToken ct = default)
    {
        // SEC-76: Check active membership before loading group so missing groups and non-members
        // both return the same 403 NotGroupMemberException without leaking group existence.
        var member = await _db.Set<GroupMember>()
            .AsNoTracking()
            .FirstOrDefaultAsync(m => m.GroupId == groupId && m.UserId == callerUserId && m.LeftAt == null, ct);
        if (member is null)
            throw new NotGroupMemberException();
        if (member.Role != GroupMemberRole.Admin)
            throw new GroupAdminRequiredException();

        var group = await _db.Set<ChatGroup>()
            .FirstOrDefaultAsync(g => g.Id == groupId, ct)
            ?? throw new NotGroupMemberException();

        if (string.IsNullOrEmpty(request.DeliveryAccessKeyHashBase64))
        {
            group.DeliveryAccessKeyHash = null;
        }
        else
        {
            byte[] hash;
            try { hash = DtoMapper.FromBase64(request.DeliveryAccessKeyHashBase64); }
            catch (FormatException)
            {
                throw new InvalidMessageRequestException("DeliveryAccessKeyHashBase64 is not valid Base64");
            }
            if (hash.Length != 32)
                throw new InvalidMessageRequestException("DeliveryAccessKeyHash must be 32 bytes (SHA-256)");
            group.DeliveryAccessKeyHash = hash;
        }

        await _db.SaveChangesAsync(ct);

        // SEC-89: propagate updated hash (or clear) from home server to participating peers.
        if (_deliveryAccessPropagator is not null)
        {
            await _deliveryAccessPropagator.PropagateAsync(groupId, group.DeliveryAccessKeyHash, ct);
        }
    }

    public async Task<Guid> SendSealedMessageAsync(
        SendSealedMessageRequest request,
        CancellationToken ct = default)
    {
        var sealedBytes = DecodeSealedPayload(request.SealedBase64);
        var now = _clock.UtcNow;

        var recipient = await _db.Set<Device>()
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(now))
            .FirstOrDefaultAsync(
                d => d.Id == request.RecipientDeviceId && d.UserId == request.RecipientUserId,
                ct);

        // Indistinguishable 401 for unknown recipient vs missing/wrong access key (anti-probing).
        if (recipient is null || !recipient.SealedSenderSupported)
            throw new SealedAccessDeniedException();

        if (!VerifyDeviceAccess(recipient, request.AccessKeyBase64))
            throw new SealedAccessDeniedException();

        if (!_recipientLimiter.TryAcquire(recipient.Id, out var retryAfter))
            throw new SealedRateLimitedException("Recipient sealed-delivery rate limit exceeded", retryAfter);

        // SEC-38: enforce overall per-recipient count/byte quota + sealed count cap in one query.
        // Never apply per-sender sub-quota on sealed sends because sender identity is hidden.
        var sealedUsage = await PendingInboxQuota.GetUsageAsync(
            _db, recipient.Id, senderDeviceId: null, now, ct, includeSealedCount: true);
        var sealedQuotaError = PendingInboxQuota.Check(
            sealedUsage,
            sealedBytes.Length,
            _relayOptions,
            checkSenderSubQuota: false,
            sealedMaxCount: _sealedOptions.MaxPendingSealedPerDevice);
        if (sealedQuotaError is not null)
            throw new RecipientInboxFullException(sealedQuotaError);

        var envelope = new MessageEnvelope
        {
            Id = Guid.NewGuid(),
            SenderDeviceId = null,
            RecipientDeviceId = recipient.Id,
            MessageType = 0,
            Sealed = true,
            Ciphertext = sealedBytes,
            CreatedAt = now,
            ExpiresAt = now.AddDays(_relayOptions.EnvelopeTtlDays),
        };

        _db.Set<MessageEnvelope>().Add(envelope);
        await _db.SaveChangesAsync(ct);

        // Log ONLY recipient + envelope metadata — never any sender information.
        _logger.LogInformation(
            "Enqueued sealed envelope {EnvelopeId} to device {RecipientDeviceId}, sealed length {Length}",
            envelope.Id,
            recipient.Id,
            sealedBytes.Length);

        if (!_notifyQueue.TryEnqueue(new EnvelopeNotifyItem(recipient.Id, envelope.Id)))
        {
            await _notifier.NotifyEnvelopeAvailableAsync(recipient.Id, envelope.Id, ct);
        }

        return envelope.Id;
    }

    public async Task<SendSealedGroupMessageResponse> SendSealedGroupMessageAsync(
        Guid groupId,
        SendSealedGroupMessageRequest request,
        CancellationToken ct = default)
    {
        if (request.Sealed is null || request.Sealed.Count == 0)
            throw new InvalidMessageRequestException("At least one sealed recipient entry is required");

        var now = _clock.UtcNow;
        var group = await _db.Set<ChatGroup>()
            .FirstOrDefaultAsync(g => g.Id == groupId, ct);
        if (group is null)
            throw new SealedAccessDeniedException();

        var groupKeyAuthorized = VerifyGroupAccess(group, request.AccessKeyBase64);

        var memberUserIds = await _db.Set<GroupMember>()
            .Where(m => m.GroupId == groupId && m.LeftAt == null)
            .Select(m => m.UserId)
            .ToListAsync(ct);

        var deliverableDevices = await _db.Set<Device>()
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(now))
            .Where(d => memberUserIds.Contains(d.UserId))
            .ToDictionaryAsync(d => d.Id, ct);

        var seenDeviceIds = new HashSet<Guid>();
        var toInsert = new List<(Guid DeviceId, byte[] Bytes)>(request.Sealed.Count);

        foreach (var item in request.Sealed)
        {
            if (!seenDeviceIds.Add(item.RecipientDeviceId))
                throw new InvalidMessageRequestException("Duplicate recipientDeviceId in sealed group send");

            var bytes = DecodeSealedPayload(item.SealedBase64);

            if (!deliverableDevices.TryGetValue(item.RecipientDeviceId, out var dev) || !dev.SealedSenderSupported)
                throw new SealedAccessDeniedException();

            if (!groupKeyAuthorized && !VerifyDeviceAccess(dev, item.AccessKeyBase64))
                throw new SealedAccessDeniedException();

            if (!_recipientLimiter.TryAcquire(dev.Id, out var retryAfter))
                throw new SealedRateLimitedException("Recipient sealed-delivery rate limit exceeded", retryAfter);

            toInsert.Add((dev.Id, bytes));
        }

        // SEC-38: batch check overall per-recipient count/byte quota + sealed count cap in one query.
        var targetIds = toInsert.Select(x => x.DeviceId).Distinct().ToList();
        var usageMap = await PendingInboxQuota.GetBatchUsageAsync(
            _db, targetIds, senderDeviceId: null, now, ct, includeSealedCount: true);

        var expiresAt = now.AddDays(_relayOptions.EnvelopeTtlDays);
        var envelopes = new List<MessageEnvelope>(toInsert.Count);
        string? lastQuotaError = null;
        foreach (var (deviceId, bytes) in toInsert)
        {
            var usage = PendingInboxQuota.GetOrCreate(usageMap, deviceId);
            var quotaError = PendingInboxQuota.Check(
                usage,
                bytes.Length,
                _relayOptions,
                checkSenderSubQuota: false,
                sealedMaxCount: _sealedOptions.MaxPendingSealedPerDevice);
            if (quotaError is not null)
            {
                lastQuotaError = quotaError;
                _logger.LogWarning("SEC-38: skipping sealed group fan-out to device {DeviceId}: {Reason}", deviceId, quotaError);
                continue;
            }
            usage.RecordAccepted(bytes.Length, isIdentifiedSender: false, isSealed: true);
            envelopes.Add(new MessageEnvelope
            {
                Id = Guid.NewGuid(),
                SenderDeviceId = null,
                RecipientDeviceId = deviceId,
                MessageType = 0,
                Sealed = true,
                GroupId = groupId,
                Ciphertext = bytes,
                CreatedAt = now,
                ExpiresAt = expiresAt,
            });
        }

        if (envelopes.Count == 0 && lastQuotaError is not null)
            throw new RecipientInboxFullException(lastQuotaError);

        _db.Set<MessageEnvelope>().AddRange(envelopes);
        group.LastActivityAt = now;
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Enqueued {Count} sealed group envelopes for group {GroupId}",
            envelopes.Count,
            groupId);

        var notifyIds = envelopes.Select(e => e.RecipientDeviceId).ToList();
        if (notifyIds.Count > 0)
        {
            await _notifier.NotifyEnvelopeAvailableManyAsync(notifyIds, envelopes[0].Id, ct);
        }

        return new SendSealedGroupMessageResponse(envelopes.Count);
    }

    private byte[] DecodeSealedPayload(string? sealedBase64)
    {
        if (string.IsNullOrWhiteSpace(sealedBase64))
            throw new InvalidMessageRequestException("SealedBase64 is required");

        byte[] bytes;
        try { bytes = DtoMapper.FromBase64(sealedBase64); }
        catch (FormatException)
        {
            throw new InvalidMessageRequestException("SealedBase64 is not valid Base64");
        }

        // Minimum: version(1) + ephemeralPub(32) + nonce(12) + tag(16) = 61 bytes.
        if (bytes.Length < 61)
            throw new InvalidMessageRequestException("Sealed payload is too short");

        var maxBytes = _relayOptions.MaxCiphertextBytes + Math.Max(0, _sealedOptions.SealedWrapperOverheadBytes);
        if (bytes.Length > maxBytes)
            throw new InvalidMessageRequestException($"Sealed payload exceeds maximum of {maxBytes} bytes");

        return bytes;
    }

    private static bool VerifyDeviceAccess(Device recipient, string? accessKeyBase64)
    {
        if (recipient.AllowUnidentifiedFromAnyone)
            return true;
        if (recipient.DeliveryAccessKeyHash is not { Length: 32 })
            return false;
        return VerifyRawKeyAgainstHash(recipient.DeliveryAccessKeyHash, accessKeyBase64);
    }

    private static bool VerifyGroupAccess(ChatGroup group, string? accessKeyBase64)
    {
        if (group.DeliveryAccessKeyHash is not { Length: 32 })
            return false;
        return VerifyRawKeyAgainstHash(group.DeliveryAccessKeyHash, accessKeyBase64);
    }

    private static bool VerifyRawKeyAgainstHash(byte[] expectedHash, string? accessKeyBase64) =>
        SenderCertCodec.VerifyRawDeliveryAccessKey(expectedHash, accessKeyBase64);

    public static string ResolveServerId(string? configured, byte[] ktPublicKey)
    {
        if (!string.IsNullOrWhiteSpace(configured))
            return configured.Trim().ToLowerInvariant();

        var prefix = Encoding.UTF8.GetBytes("gdot/server-id/v1");
        var buf = new byte[prefix.Length + ktPublicKey.Length];
        Buffer.BlockCopy(prefix, 0, buf, 0, prefix.Length);
        Buffer.BlockCopy(ktPublicKey, 0, buf, prefix.Length, ktPublicKey.Length);
        var hash = SHA256.HashData(buf);
        var bytes = hash[..16];
        bytes[6] = (byte)((bytes[6] & 0x0F) | 0x50);
        bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
        return new Guid(bytes).ToString("D");
    }
}
