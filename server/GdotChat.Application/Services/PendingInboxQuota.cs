using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;

namespace GdotChat.Application.Services;

/// <summary>
/// SEC-38: enforces configurable per-recipient-device pending inbox quotas (envelope count and
/// ciphertext byte total) plus a per-identified-sender sub-quota across all enqueue paths.
/// Uses a single indexed aggregate query (<c>(RecipientDeviceId, CreatedAt)</c>) with
/// <c>octet_length("Ciphertext")</c> on PostgreSQL so zero ciphertext bytes leave the database.
/// </summary>
public static class PendingInboxQuota
{
    public sealed class Usage
    {
        public int TotalCount { get; set; }
        public long TotalBytes { get; set; }
        public int SenderCount { get; set; }
        public int SealedCount { get; set; }

        public void RecordAccepted(int incomingBytes, bool isIdentifiedSender, bool isSealed)
        {
            TotalCount++;
            TotalBytes += incomingBytes;
            if (isIdentifiedSender) SenderCount++;
            if (isSealed) SealedCount++;
        }
    }

    public static string? Check(
        Usage usage,
        int incomingBytes,
        RelayOptions options,
        bool checkSenderSubQuota,
        int? sealedMaxCount = null)
    {
        var maxTotal = options.EffectiveMaxPendingPerRecipientDevice;
        var maxBytes = options.EffectiveMaxPendingBytesPerRecipientDevice;
        var maxPerSender = options.EffectiveMaxPendingPerSenderToRecipientDevice;

        if (sealedMaxCount.HasValue && usage.SealedCount >= Math.Max(1, sealedMaxCount.Value))
            return "Recipient sealed inbox is full";

        if (usage.TotalCount >= maxTotal)
            return $"Recipient inbox is full (pending count limit {maxTotal} reached)";

        if (usage.TotalBytes + incomingBytes > maxBytes)
            return $"Recipient inbox is full (pending byte limit {maxBytes} reached)";

        if (checkSenderSubQuota && usage.SenderCount >= maxPerSender)
            return $"Recipient inbox is full for this sender (per-sender pending limit {maxPerSender} reached)";

        return null;
    }

    public static async Task<Usage> GetUsageAsync(
        DbContext db,
        Guid recipientDeviceId,
        Guid? senderDeviceId,
        DateTimeOffset now,
        CancellationToken ct,
        bool includeSealedCount = false)
    {
        var row = await db.Set<MessageEnvelope>()
            .AsNoTracking()
            .Where(e => e.RecipientDeviceId == recipientDeviceId && e.ExpiresAt > now)
            .GroupBy(_ => 1)
            .Select(g => new
            {
                TotalCount = g.Count(),
                TotalBytes = g.Sum(e => (long)e.Ciphertext.Length),
                SenderCount = senderDeviceId.HasValue
                    ? g.Count(e => e.SenderDeviceId == senderDeviceId.Value)
                    : 0,
                SealedCount = includeSealedCount
                    ? g.Count(e => e.Sealed)
                    : 0,
            })
            .FirstOrDefaultAsync(ct);

        if (row is null)
            return new Usage();

        return new Usage
        {
            TotalCount = row.TotalCount,
            TotalBytes = row.TotalBytes,
            SenderCount = row.SenderCount,
            SealedCount = row.SealedCount,
        };
    }

    public static async Task<Dictionary<Guid, Usage>> GetBatchUsageAsync(
        DbContext db,
        IReadOnlyCollection<Guid> recipientDeviceIds,
        Guid? senderDeviceId,
        DateTimeOffset now,
        CancellationToken ct,
        bool includeSealedCount = false)
    {
        if (recipientDeviceIds.Count == 0)
            return new Dictionary<Guid, Usage>();

        var rows = await db.Set<MessageEnvelope>()
            .AsNoTracking()
            .Where(e => recipientDeviceIds.Contains(e.RecipientDeviceId) && e.ExpiresAt > now)
            .GroupBy(e => e.RecipientDeviceId)
            .Select(g => new
            {
                DeviceId = g.Key,
                TotalCount = g.Count(),
                TotalBytes = g.Sum(e => (long)e.Ciphertext.Length),
                SenderCount = senderDeviceId.HasValue
                    ? g.Count(e => e.SenderDeviceId == senderDeviceId.Value)
                    : 0,
                SealedCount = includeSealedCount
                    ? g.Count(e => e.Sealed)
                    : 0,
            })
            .ToListAsync(ct);

        var map = new Dictionary<Guid, Usage>(recipientDeviceIds.Count);
        foreach (var r in rows)
        {
            map[r.DeviceId] = new Usage
            {
                TotalCount = r.TotalCount,
                TotalBytes = r.TotalBytes,
                SenderCount = r.SenderCount,
                SealedCount = r.SealedCount,
            };
        }
        return map;
    }

    public static Usage GetOrCreate(Dictionary<Guid, Usage> map, Guid deviceId)
    {
        if (!map.TryGetValue(deviceId, out var usage))
        {
            usage = new Usage();
            map[deviceId] = usage;
        }
        return usage;
    }
}
