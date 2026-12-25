namespace GdotChat.Application.Options;

public class RelayOptions
{
    public const string SectionName = "Relay";

    public int EnvelopeTtlDays { get; set; } = 7;
    public int PreKeyLowThreshold { get; set; } = 10;

    /// <summary>
    /// Maximum ciphertext length (bytes after Base64 decode) accepted by POST /v1/messages.
    /// Derived from the client plaintext limit of 10_000 characters:
    /// worst-case UTF-8 is 4 bytes/char → 40_000 bytes, plus JSON text-payload wrapper
    /// (~32 bytes) and Signal PreKeyWhisperMessage / session overhead (a few KiB).
    /// 64 KiB (65536) is a documented bound with headroom without unbounded relay storage.
    /// </summary>
    public int MaxCiphertextBytes { get; set; } = 64 * 1024;

    /// <summary>
    /// Maximum number of expired envelopes deleted per SQL statement by the hourly purge.
    /// Values &lt;= 0 fall back to 1000.
    /// </summary>
    public int PurgeBatchSize { get; set; } = 1000;

    /// <summary>SEC-38: maximum pending envelopes stored for a single recipient device across all senders.</summary>
    public int MaxPendingPerRecipientDevice { get; set; } = 5000;

    /// <summary>SEC-38: maximum total pending ciphertext bytes stored for a single recipient device (default 256 MiB).</summary>
    public long MaxPendingBytesPerRecipientDevice { get; set; } = 256L * 1024 * 1024;

    /// <summary>SEC-38: maximum pending envelopes from a single identified sender device to a single recipient device.</summary>
    public int MaxPendingPerSenderToRecipientDevice { get; set; } = 500;

    public int EffectiveMaxPendingPerRecipientDevice => Math.Max(1, MaxPendingPerRecipientDevice);
    public long EffectiveMaxPendingBytesPerRecipientDevice => Math.Max(1024L, MaxPendingBytesPerRecipientDevice);
    public int EffectiveMaxPendingPerSenderToRecipientDevice =>
        Math.Clamp(MaxPendingPerSenderToRecipientDevice, 1, EffectiveMaxPendingPerRecipientDevice);
}
