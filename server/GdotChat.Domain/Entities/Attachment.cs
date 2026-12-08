using GdotChat.Domain.Enums;

namespace GdotChat.Domain.Entities;

public class Attachment
{
    public Guid Id { get; set; }
    public Guid SenderDeviceId { get; set; }
    public Device SenderDevice { get; set; } = null!;
    /// <summary>
    /// 1:1 attachments: the contact. Every device of this user, and every other device of the
    /// sender's user, may download (BUG-04: not tied to one device). Null for group attachments.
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
