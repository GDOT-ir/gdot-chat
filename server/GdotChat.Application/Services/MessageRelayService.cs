using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Mapping;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

public class MessageRelayService : IMessageRelayService
{
    private readonly GdotChat.Application.Identity.IdentityClock _identityClock;
    private readonly DbContext _db;
    private readonly IMessageNotifier _notifier;
    private readonly IEnvelopeNotifyQueue _notifyQueue;
    private readonly RelayOptions _relayOptions;
    private readonly SealedSenderOptions _sealedOptions;
    private readonly ILogger<MessageRelayService> _logger;

    public MessageRelayService(
        DbContext db,
        IMessageNotifier notifier,
        IEnvelopeNotifyQueue notifyQueue,
        IOptions<RelayOptions> relayOptions,
        ILogger<MessageRelayService> logger,
        GdotChat.Application.Identity.IdentityClock? identityClock = null,
        IOptions<SealedSenderOptions>? sealedOptions = null)
    {
        _identityClock = identityClock ?? GdotChat.Application.Identity.IdentityClock.System;
        _db = db;
        _notifier = notifier;
        _notifyQueue = notifyQueue;
        _relayOptions = relayOptions.Value;
        _sealedOptions = sealedOptions?.Value ?? new SealedSenderOptions();
        _logger = logger;
    }

    public async Task<Guid> EnqueueAsync(
        Guid senderDeviceId,
        SendMessageRequest request,
        CancellationToken ct = default)
    {
        if (_sealedOptions.RequireSealed)
        {
            throw new InvalidMessageRequestException(
                "Identified message sends are disabled on this server; use sealed delivery");
        }

        if (request.MessageType is not (2 or 3))
        {
            throw new InvalidMessageRequestException(
                "MessageType must be 2 (WhisperMessage) or 3 (PreKeyWhisperMessage)");
        }

        if (string.IsNullOrWhiteSpace(request.CiphertextBase64))
        {
            throw new InvalidMessageRequestException("CiphertextBase64 is required");
        }

        byte[] ciphertext;
        try
        {
            ciphertext = DtoMapper.FromBase64(request.CiphertextBase64);
        }
        catch (FormatException)
        {
            throw new InvalidMessageRequestException("CiphertextBase64 is not valid Base64");
        }

        if (ciphertext.Length == 0)
        {
            throw new InvalidMessageRequestException("Ciphertext must not be empty");
        }

        if (ciphertext.Length > _relayOptions.MaxCiphertextBytes)
        {
            throw new InvalidMessageRequestException(
                $"Ciphertext exceeds maximum of {_relayOptions.MaxCiphertextBytes} bytes");
        }

        var recipientExists = await _db.Set<Device>()
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow)) // pending devices get nothing
            .AnyAsync(
                d => d.Id == request.RecipientDeviceId
                     && d.UserId == request.RecipientUserId,
                ct);
        if (!recipientExists)
            throw new DeviceNotFoundException();

        var recipientDeviceId = request.RecipientDeviceId;
        var now = DateTimeOffset.UtcNow;

        // SEC-38: enforce per-recipient count/byte quotas and per-sender sub-quota in one query.
        var usage = await PendingInboxQuota.GetUsageAsync(_db, recipientDeviceId, senderDeviceId, now, ct);
        var quotaError = PendingInboxQuota.Check(usage, ciphertext.Length, _relayOptions, checkSenderSubQuota: true);
        if (quotaError is not null)
            throw new RecipientInboxFullException(quotaError);

        var envelope = new MessageEnvelope
        {
            Id = Guid.NewGuid(),
            SenderDeviceId = senderDeviceId,
            RecipientDeviceId = recipientDeviceId,
            MessageType = request.MessageType,
            Sealed = false,
            Ciphertext = ciphertext,
            CreatedAt = now,
            ExpiresAt = now.AddDays(_relayOptions.EnvelopeTtlDays),
        };

        _db.Set<MessageEnvelope>().Add(envelope);
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Enqueued envelope {EnvelopeId} to device {RecipientDeviceId}, ciphertext length {Length}",
            envelope.Id,
            recipientDeviceId,
            envelope.Ciphertext.Length);

        if (!_notifyQueue.TryEnqueue(new EnvelopeNotifyItem(recipientDeviceId, envelope.Id)))
        {
            _logger.LogWarning(
                "Envelope notify queue full for 1:1 envelope {EnvelopeId}; falling back to direct notify",
                envelope.Id);
            await _notifier.NotifyEnvelopeAvailableAsync(recipientDeviceId, envelope.Id, ct);
        }
        return envelope.Id;
    }

    public async Task<IReadOnlyList<MessageEnvelopeDto>> GetPendingForDeviceAsync(
        Guid deviceId,
        int limit,
        CancellationToken ct = default)
    {
        limit = Math.Clamp(limit, 1, 100);
        var now = DateTimeOffset.UtcNow;

        var envelopes = await _db.Set<MessageEnvelope>()
            .AsNoTracking()
            .Where(e => e.RecipientDeviceId == deviceId && e.ExpiresAt > now)
            .OrderBy(e => e.CreatedAt)
            .Take(limit)
            .Select(e => new
            {
                e.Id,
                e.SenderDeviceId,
                SenderUserId = e.SenderDevice != null ? (Guid?)e.SenderDevice.UserId : null,
                e.MessageType,
                e.Ciphertext,
                e.CreatedAt,
                e.GroupId,
                e.Sealed,
                e.OriginServerDomain,
            })
            .ToListAsync(ct);

        return envelopes
            .Select(e => new MessageEnvelopeDto(
                e.Id,
                e.SenderDeviceId,
                e.SenderUserId,
                e.MessageType,
                DtoMapper.ToBase64(e.Ciphertext),
                e.CreatedAt,
                e.GroupId,
                e.Sealed,
                e.OriginServerDomain))
            .ToList();
    }

    public async Task AckAsync(Guid deviceId, Guid envelopeId, CancellationToken ct = default)
    {
        var envelope = await _db.Set<MessageEnvelope>()
            .FirstOrDefaultAsync(e => e.Id == envelopeId, ct)
            ?? throw new EnvelopeNotFoundException();

        if (envelope.RecipientDeviceId != deviceId)
            throw new ForbiddenDeviceException();

        _db.Set<MessageEnvelope>().Remove(envelope);
        await _db.SaveChangesAsync(ct);
    }

    public async Task<int> PurgeExpiredAsync(CancellationToken ct = default)
    {
        // Same clock source as EnqueueAsync / GetPendingForDeviceAsync (DateTimeOffset.UtcNow).
        var now = DateTimeOffset.UtcNow;
        var batchSize = _relayOptions.PurgeBatchSize > 0 ? _relayOptions.PurgeBatchSize : 1000;
        var envelopes = _db.Set<MessageEnvelope>();
        var totalDeleted = 0;

        // Deleted entirely in SQL in bounded batches (index range scan on ExpiresAt):
        // no entity / ciphertext hydration, and each batch commits in its own short statement.
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var batchDeleted = await envelopes
                .Where(e => envelopes
                    .Where(x => x.ExpiresAt < now)
                    .OrderBy(x => x.ExpiresAt)
                    .Select(x => x.Id)
                    .Take(batchSize)
                    .Contains(e.Id))
                .ExecuteDeleteAsync(ct);

            totalDeleted += batchDeleted;
            if (batchDeleted < batchSize) break;
        }

        if (totalDeleted > 0)
            _logger.LogInformation("Purged {Count} expired envelopes", totalDeleted);
        return totalDeleted;
    }
}
