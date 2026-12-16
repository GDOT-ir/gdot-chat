using GdotChat.Application.DTOs;

namespace GdotChat.Application.Interfaces;

/// <summary>Phase 3 round 1b — opaque relay for chat-history segments between own devices.</summary>
public interface IHistoryBlobService
{
    Task<CreateHistoryBlobResponse> CreateAsync(Guid senderDeviceId, CreateHistoryBlobRequest request, CancellationToken ct = default);
    Task PutChunkAsync(Guid senderDeviceId, Guid blobId, int chunkIndex, Stream body, long? contentLength, CancellationToken ct = default);
    Task CompleteAsync(Guid senderDeviceId, Guid blobId, CancellationToken ct = default);
    Task GetChunkAsync(Guid recipientDeviceId, Guid blobId, int chunkIndex, Stream destination, CancellationToken ct = default);
    /// <summary>The recipient has everything: the blob is deleted at once.</summary>
    Task DownloadCompleteAsync(Guid recipientDeviceId, Guid blobId, CancellationToken ct = default);
    /// <summary>Sender or recipient abandons the blob (cancel / restart).</summary>
    Task DeleteAsync(Guid callerDeviceId, Guid blobId, CancellationToken ct = default);
    Task<int> PurgeExpiredAsync(CancellationToken ct = default);
}
