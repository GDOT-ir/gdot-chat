namespace GdotChat.Application.DTOs;

/// <summary>A segment for exactly one other device of the caller's own account.</summary>
public record CreateHistoryBlobRequest(Guid RecipientDeviceId, long SizeBytes);

public record CreateHistoryBlobResponse(
    Guid BlobId,
    int ChunkSizeBytes,
    int ChunkCount,
    DateTimeOffset ExpiresAt);
