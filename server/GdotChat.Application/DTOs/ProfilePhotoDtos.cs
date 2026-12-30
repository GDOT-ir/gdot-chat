namespace GdotChat.Application.DTOs;

public record UploadProfilePhotoResponse(
    Guid BlobId,
    long SizeBytes,
    DateTimeOffset UpdatedAt,
    string? FederationToken = null,
    string? FederationDomain = null);

public record ProfilePhotoDownloadResult(
    Guid BlobId,
    long SizeBytes);
