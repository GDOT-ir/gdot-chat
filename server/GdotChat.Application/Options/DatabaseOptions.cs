namespace GdotChat.Application.Options;

/// <summary>
/// PERF-14: PostgreSQL connection-pool, timeout and slow-query observability settings.
/// Pool and connection-timeout values are applied to <c>ConnectionStrings:Default</c> only when the
/// connection string does not already set them explicitly.
/// </summary>
public sealed class DatabaseOptions
{
    public const string SectionName = "Database";

    public const int DefaultMaxPoolSize = 50;
    public const int DefaultMinPoolSize = 2;
    public const int DefaultConnectionTimeoutSeconds = 15;
    public const int DefaultConnectionIdleLifetimeSeconds = 300;
    public const int DefaultCommandTimeoutSeconds = 30;
    public const int DefaultSlowQueryThresholdMs = 250;

    /// <summary>Maximum pooled connections per API instance (kept below PostgreSQL's usable slots).</summary>
    public int MaxPoolSize { get; set; } = DefaultMaxPoolSize;

    /// <summary>Minimum pooled connections kept open (forced to 0 in the Testing environment).</summary>
    public int MinPoolSize { get; set; } = DefaultMinPoolSize;

    /// <summary>Seconds to wait for a connection from the pool / server before failing.</summary>
    public int ConnectionTimeoutSeconds { get; set; } = DefaultConnectionTimeoutSeconds;

    /// <summary>Seconds an idle pooled connection is kept before being closed.</summary>
    public int ConnectionIdleLifetimeSeconds { get; set; } = DefaultConnectionIdleLifetimeSeconds;

    /// <summary>EF Core command timeout in seconds.</summary>
    public int CommandTimeoutSeconds { get; set; } = DefaultCommandTimeoutSeconds;

    /// <summary>Queries taking at least this many milliseconds are logged and counted. Values &lt;= 0 disable it.</summary>
    public int SlowQueryThresholdMs { get; set; } = DefaultSlowQueryThresholdMs;

    public int GetNormalizedMaxPoolSize() => MaxPoolSize > 0 ? MaxPoolSize : DefaultMaxPoolSize;

    public int GetNormalizedMinPoolSize() => Math.Max(0, MinPoolSize);

    public int GetNormalizedConnectionTimeoutSeconds() =>
        ConnectionTimeoutSeconds > 0 ? ConnectionTimeoutSeconds : DefaultConnectionTimeoutSeconds;

    public int GetNormalizedConnectionIdleLifetimeSeconds() =>
        ConnectionIdleLifetimeSeconds > 0 ? ConnectionIdleLifetimeSeconds : DefaultConnectionIdleLifetimeSeconds;

    public int GetNormalizedCommandTimeoutSeconds() =>
        CommandTimeoutSeconds > 0 ? CommandTimeoutSeconds : DefaultCommandTimeoutSeconds;
}
