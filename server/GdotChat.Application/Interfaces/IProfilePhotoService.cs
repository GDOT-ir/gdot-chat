using GdotChat.Application.DTOs;

namespace GdotChat.Application.Interfaces;

public interface IProfilePhotoService
{
    Task<UploadProfilePhotoResponse> PutAsync(
        Guid userId,
        Guid deviceId,
        Guid blobId,
        string? previousBlobIdHeader,
        Stream body,
        long? contentLength,
        CancellationToken ct = default);

    Task DeleteAsync(Guid userId, Guid deviceId, CancellationToken ct = default);

    Task<ProfilePhotoDownloadResult> GetInfoAsync(Guid blobId, CancellationToken ct = default);

    Task StreamAsync(Guid blobId, Stream destination, CancellationToken ct = default);
}
