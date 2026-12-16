using GdotChat.Domain.Enums;

namespace GdotChat.Domain.Entities;

/// <summary>
/// Phase 3 round 1b — one encrypted segment of a chat-history transfer between two devices of the
/// SAME user. The server only stores opaque ciphertext: the keys exist only on the two phones
/// (agreed over the direct Signal channel after a fresh QR scan). Exactly one recipient device may
/// download it; it is deleted as soon as that device confirms, or after the TTL (24 h).
/// </summary>
public class HistoryBlob
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public Guid SenderDeviceId { get; set; }
    public Guid RecipientDeviceId { get; set; }
    public long SizeBytes { get; set; }
    public int ChunkSizeBytes { get; set; }
    public int ChunkCount { get; set; }
    public AttachmentStatus Status { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
    public DateTimeOffset? CompletedAt { get; set; }
}
