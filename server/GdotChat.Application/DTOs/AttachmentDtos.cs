namespace GdotChat.Application.DTOs;

/// <summary>
/// 1:1: <paramref name="RecipientUserId"/> is the contact (all their devices and the sender's
/// other devices may download). Group: <paramref name="GroupId"/> set, recipient ignored.
/// Round 9 Phase 9b: <paramref name="Federated"/> allows uploading encrypted media for a
/// remote peer whose user ID does not exist in the local database.
/// </summary>
public record CreateAttachmentRequest(
    Guid? RecipientUserId,
    long SizeBytes,
    Guid? GroupId = null,
    bool Federated = false);

public record CreateAttachmentResponse(
    Guid AttachmentId,
    int ChunkSizeBytes,
    int ChunkCount,
    DateTimeOffset ExpiresAt,
    string? FederationDownloadToken = null);

public record AttachmentStatusDto(
    Guid AttachmentId,
    long SizeBytes,
    int ChunkSizeBytes,
    int ChunkCount,
    IReadOnlyList<int> UploadedChunks,
    string Status,
    DateTimeOffset ExpiresAt);
