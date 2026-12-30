namespace GdotChat.Application.Interfaces;

/// <summary>
/// Dedicated object-storage contract for encrypted profile photos under the
/// <c>profile-photos/{blobId}</c> prefix so collision with Attachment / HistoryBlob
/// objects (<c>attachments/{id}/{chunk}</c>) is structurally impossible.
/// </summary>
public interface IProfilePhotoStorage
{
    Task PutAsync(Guid blobId, Stream ciphertext, long sizeBytes, CancellationToken ct = default);
    Task GetAsync(Guid blobId, Stream destination, CancellationToken ct = default);
    Task<long?> GetSizeAsync(Guid blobId, CancellationToken ct = default);
    Task DeleteAsync(Guid blobId, CancellationToken ct = default);
}
