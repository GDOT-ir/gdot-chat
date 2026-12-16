namespace GdotChat.Domain.Entities;

/// <summary>
/// Per-recipient-device download tracking (BUG-03 option B for groups; BUG-04 for 1:1).
/// One row per recipient device present when the attachment was created — for 1:1 the
/// contact's devices plus (Phase 3 round 1) the sender's OTHER devices; the blob is
/// deleted once every still-eligible tracked device has completed, or at TTL.
/// </summary>
public class AttachmentDownload
{
    public Guid AttachmentId { get; set; }
    public Attachment Attachment { get; set; } = null!;
    public Guid DeviceId { get; set; }
    public Device Device { get; set; } = null!;
    /// <summary>Owner of <see cref="DeviceId"/> at snapshot time (membership checks).</summary>
    public Guid UserId { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset? CompletedAt { get; set; }
}
