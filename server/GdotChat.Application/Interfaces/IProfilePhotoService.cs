using GdotChat.Application.DTOs;

namespace GdotChat.Application.Interfaces;

public interface IProfilePhotoService
{
    Task<UploadProfilePhotoResponse> PutAsync(
        Guid userId,
        Guid deviceId,
        Guid blobId,
        string? previousBlobIdHeader,
        string? downloadTokenHashHeader,
        Stream body,
        long? contentLength,
        CancellationToken ct = default);

    Task DeleteAsync(Guid userId, Guid deviceId, CancellationToken ct = default);

    Task<ProfilePhotoDownloadResult> GetAnonymousInfoAsync(
        Guid blobId,
        string? downloadTokenHeader,
        CancellationToken ct = default);

    Task StreamAsync(Guid blobId, Stream destination, CancellationToken ct = default);
}
