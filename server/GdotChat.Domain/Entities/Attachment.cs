using GdotChat.Domain.Enums;

namespace GdotChat.Domain.Entities;

public class Attachment
{
    public Guid Id { get; set; }
    /// <summary>Null for anonymous sealed-sender attachment uploads (Round 6).</summary>
    public Guid? SenderDeviceId { get; set; }
    public Device? SenderDevice { get; set; }
    /// <summary>True when uploaded with a one-time anonymous upload token.</summary>
    public bool Anonymous { get; set; }
    /// <summary>
    /// SHA-256("gdot/upload-token/v1" || token) while Status == Uploading for anonymous uploads;
    /// cleared on Complete so no upload credential remains persisted.
    /// </summary>
    public byte[]? UploadTokenHash { get; set; }
    /// <summary>
    /// SHA-256 hash (32 bytes) of the client-generated random 32-byte capability token.
    /// Verified in constant time on anonymous GET /v1/attachments/{id}/chunks/{index}/anonymous.
    /// </summary>
    public byte[]? DownloadTokenHash { get; set; }
    /// <summary>
    /// 1:1 attachment recipient user (BUG-04: every device of this user may download;
    /// for identified uploads, the sender's other devices may also download).
    /// Null for group attachments.
    /// </summary>
    public Guid? RecipientUserId { get; set; }
    public User? RecipientUser { get; set; }
    /// <summary>When set, any current group member may download.</summary>
    public Guid? GroupId { get; set; }
    public ChatGroup? Group { get; set; }
    public long PlainSizeBytes { get; set; }
    public int ChunkSizeBytes { get; set; }
    public int ChunkCount { get; set; }
    public AttachmentStatus Status { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
    public DateTimeOffset? CompletedAt { get; set; }
    public DateTimeOffset? DownloadedAt { get; set; }
}
