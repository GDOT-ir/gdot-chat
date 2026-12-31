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

    /// <summary>Per-token anonymous download budget per window (default: 120/min per token).</summary>
    public int DownloadPermitLimit { get; set; } = 120;

    /// <summary>Per-IP anonymous download budget per window (default: 240/min per IP).</summary>
    public int AnonymousDownloadIpPermitLimit { get; set; } = 240;

    /// <summary>Server-wide anonymous download budget per window (default: 2,000/min global).</summary>
    public int AnonymousDownloadGlobalPermitLimit { get; set; } = 2000;

    /// <summary>Fixed-window length in seconds for anonymous photo download limits (default: 60s).</summary>
    public int AnonymousDownloadWindowSeconds { get; set; } = 60;

    public int DeletePermitLimit { get; set; } = 30;
}
