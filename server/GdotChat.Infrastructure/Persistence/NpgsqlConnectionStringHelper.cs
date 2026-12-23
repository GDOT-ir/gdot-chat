using GdotChat.Application.Options;
using Npgsql;

namespace GdotChat.Infrastructure.Persistence;

/// <summary>
/// PERF-14: applies <see cref="DatabaseOptions"/> pool/timeout defaults to an Npgsql connection string
/// without overriding values the operator set explicitly in the connection string.
/// </summary>
public static class NpgsqlConnectionStringHelper
{
    // Canonical Npgsql keyword names (aliases such as "MaxPoolSize" map onto these).
    private const string MaxPoolSizeKey = "Maximum Pool Size";
    private const string MinPoolSizeKey = "Minimum Pool Size";
    private const string TimeoutKey = "Timeout";
    private const string ConnectionIdleLifetimeKey = "Connection Idle Lifetime";

    /// <param name="connectionString">The configured connection string.</param>
    /// <param name="options">Database options (defaults are used when null).</param>
    /// <param name="isTesting">When true, Minimum Pool Size defaults to 0 so tests hold no idle connections.</param>
    public static string ApplyDefaults(string connectionString, DatabaseOptions? options, bool isTesting = false)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        options ??= new DatabaseOptions();

        var builder = new NpgsqlConnectionStringBuilder(connectionString);

        if (!builder.ShouldSerialize(MaxPoolSizeKey))
            builder.MaxPoolSize = options.GetNormalizedMaxPoolSize();

        if (!builder.ShouldSerialize(MinPoolSizeKey))
            builder.MinPoolSize = isTesting ? 0 : options.GetNormalizedMinPoolSize();

        // A minimum above the maximum is rejected by Npgsql; clamp only values we control.
        if (builder.MinPoolSize > builder.MaxPoolSize)
            builder.MinPoolSize = builder.MaxPoolSize;

        if (!builder.ShouldSerialize(TimeoutKey))
            builder.Timeout = options.GetNormalizedConnectionTimeoutSeconds();

        if (!builder.ShouldSerialize(ConnectionIdleLifetimeKey))
            builder.ConnectionIdleLifetime = options.GetNormalizedConnectionIdleLifetimeSeconds();

        return builder.ConnectionString;
    }
}
