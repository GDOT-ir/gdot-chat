namespace GdotChat.Domain.Entities;

/// <summary>
/// SEC-25: durable transactional outbox row for object-storage deletions (history blobs and
/// attachments). Inserted atomically inside the same PostgreSQL transaction that removes the
/// metadata rows so transient RustFS/MinIO failures or mid-flight crashes never orphan objects.
/// </summary>
public class PendingObjectDeletion
{
    public Guid Id { get; set; }
    /// <summary>Attachment or HistoryBlob ID (matches IAttachmentStorage.DeleteAttachmentAsync).</summary>
    public Guid ObjectId { get; set; }
    public int ChunkCount { get; set; }
    /// <summary>Reason the object was queued, e.g. "account_delete_history_blob" or "account_delete_attachment".</summary>
    public string Reason { get; set; } = "account_delete";
    public DateTimeOffset CreatedAt { get; set; }
    public int Attempts { get; set; }
    public DateTimeOffset NextRetryAt { get; set; }
    /// <summary>Last storage deletion error message, truncated to 500 chars.</summary>
    public string? LastError { get; set; }
}
