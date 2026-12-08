namespace GdotChat.Application.DTOs;

/// <summary>
/// 1:1: <paramref name="RecipientUserId"/> is the contact (all their devices and the sender's
/// other devices may download). Group: <paramref name="GroupId"/> set, recipient ignored.
/// </summary>
public record CreateAttachmentRequest(
    Guid? RecipientUserId,
    long SizeBytes,
    Guid? GroupId = null);

public record CreateAttachmentResponse(
    Guid AttachmentId,
    int ChunkSizeBytes,
    int ChunkCount,
    DateTimeOffset ExpiresAt);

public record AttachmentStatusDto(
    Guid AttachmentId,
    long SizeBytes,
    int ChunkSizeBytes,
    int ChunkCount,
    IReadOnlyList<int> UploadedChunks,
    string Status,
    DateTimeOffset ExpiresAt);
