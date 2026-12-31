namespace GdotChat.Application.Options;

public class AttachmentOptions
{
    public const string SectionName = "Attachments";
    public const int GcmTagBytes = 16;

    public long MaxSizeBytes { get; set; } = 1024L * 1024L * 1024L;
    public int ChunkSizeBytes { get; set; } = 4 * 1024 * 1024;
    public int TtlDays { get; set; } = 7;
    public int MaxActivePerDevice { get; set; } = 20;
    public int CreatePermitLimit { get; set; } = 20;

    /// <summary>Per-token anonymous chunk download budget per window (default: 180/min per token).</summary>
    public int ChunkPermitLimit { get; set; } = 180;

    /// <summary>Per-IP anonymous chunk download budget per window (default: 360/min per IP).</summary>
    public int AnonymousChunkDownloadIpPermitLimit { get; set; } = 360;

    /// <summary>Server-wide anonymous chunk download budget per window (default: 3,600/min global).</summary>
    public int AnonymousChunkDownloadGlobalPermitLimit { get; set; } = 3600;

    /// <summary>Fixed-window length in seconds for anonymous attachment chunk download limits (default: 60s).</summary>
    public int AnonymousChunkDownloadWindowSeconds { get; set; } = 60;

    /// <summary>PERF-09: max expired attachments/tokens purged per batch (<= 0 falls back to 100).</summary>
    public int PurgeBatchSize { get; set; } = 100;
}
