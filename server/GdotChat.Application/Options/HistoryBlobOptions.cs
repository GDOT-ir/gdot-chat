namespace GdotChat.Application.Options;

/// <summary>Phase 3 round 1b — limits of the chat-history relay (/v1/history-blobs).</summary>
public class HistoryBlobOptions
{
    public const string SectionName = "HistoryBlobs";

    /// <summary>Largest segment one blob may hold (the client uses ~8 MiB segments).</summary>
    public long MaxSizeBytes { get; set; } = 64L * 1024L * 1024L;
    /// <summary>Upload / download piece size (same order as attachments so request limits fit).</summary>
    public int ChunkSizeBytes { get; set; } = 4 * 1024 * 1024;
    /// <summary>Unfinished blobs are removed after this many hours (Arian, Dec 16 2026: 24 h).</summary>
    public int TtlHours { get; set; } = 24;
    /// <summary>Blobs one sending device may have on the server at the same time.</summary>
    public int MaxActivePerDevice { get; set; } = 6;
    /// <summary>Blob creations per device per hour.</summary>
    public int CreatePermitLimit { get; set; } = 600;
    /// <summary>Piece uploads / downloads per device per minute.</summary>
    public int ChunkPermitLimit { get; set; } = 600;

    /// <summary>PERF-09: max expired history blobs purged per batch (<= 0 falls back to 100).</summary>
    public int PurgeBatchSize { get; set; } = 100;
}
