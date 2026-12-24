namespace GdotChat.Application.Options;

/// <summary>
/// PERF-18: retention, interval, and batching settings for background purging of expired
/// <c>refresh_tokens</c> and <c>link_sessions</c>. Hard minimums are always enforced by the
/// <c>Effective*</c> properties so misconfiguration (0 or negative values) can never delete
/// unexpired refresh tokens and break reuse/theft detection.
/// </summary>
public class AuthStatePurgeOptions
{
    public const string SectionName = "AuthStatePurge";

    public const int MinRefreshTokenRetentionDays = 1;
    public const int MinLinkSessionRetentionHours = 1;
    public const int MinIntervalMinutes = 5;
    public const int DefaultBatchSize = 1000;

    /// <summary>
    /// Days past <c>ExpiresAt</c> to retain refresh token rows before purging (default 7, min 1).
    /// Purge decisions use <c>ExpiresAt</c> only, never <c>RevokedAt</c>.
    /// </summary>
    public int RefreshTokenRetentionDays { get; set; } = 7;

    /// <summary>
    /// Hours past <c>ExpiresAt</c> to retain link session rows before purging (default 24, min 1),
    /// regardless of approved or consumed state.
    /// </summary>
    public int LinkSessionRetentionHours { get; set; } = 24;

    /// <summary>Minutes between purge sweeps (default 60, min 5).</summary>
    public int IntervalMinutes { get; set; } = 60;

    /// <summary>Rows deleted per SQL statement (&lt;= 0 falls back to 1000).</summary>
    public int BatchSize { get; set; } = DefaultBatchSize;

    public int EffectiveRefreshTokenRetentionDays =>
        Math.Max(MinRefreshTokenRetentionDays, RefreshTokenRetentionDays);

    public int EffectiveLinkSessionRetentionHours =>
        Math.Max(MinLinkSessionRetentionHours, LinkSessionRetentionHours);

    public int EffectiveIntervalMinutes =>
        Math.Max(MinIntervalMinutes, IntervalMinutes);

    public int EffectiveBatchSize =>
        BatchSize <= 0 ? DefaultBatchSize : BatchSize;
}
