namespace GdotChat.Application.Options;

public class ProfilePhotoOptions
{
    public const string SectionName = "ProfilePhotos";

    /// <summary>8-byte noncePrefix + 16-byte GCM authentication tag.</summary>
    public const int MinBlobBytes = 25;

    /// <summary>256 KiB padded plaintext + 64 bytes framing/AEAD headroom.</summary>
    public const long DefaultMaxBlobBytes = 256L * 1024L + 64L;

    public long MaxBlobBytes { get; set; } = DefaultMaxBlobBytes;

    public int UploadPermitLimit { get; set; } = 30;

    public int DownloadPermitLimit { get; set; } = 120;

    public int DeletePermitLimit { get; set; } = 30;
}
