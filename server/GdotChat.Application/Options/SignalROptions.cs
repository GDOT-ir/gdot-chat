namespace GdotChat.Application.Options;

/// <summary>
/// PERF-04 + SEC-11: SignalR backplane and connection-hardening options.
/// When <see cref="RedisConnectionString"/> is null or whitespace (default), SignalR runs in-memory
/// with zero external Redis dependency.
/// </summary>
public sealed class SignalROptions
{
    public const string SectionName = "SignalR";
    public const string DefaultRedisChannelPrefix = "gdotchat";
    public const int DefaultMaxConnectionsPerDevice = 4;
    public const long DefaultMaximumReceiveMessageSizeBytes = 16 * 1024;

    public string? RedisConnectionString { get; set; }
    public string RedisChannelPrefix { get; set; } = DefaultRedisChannelPrefix;

    /// <summary>SEC-11: maximum concurrent SignalR connections kept per device (oldest evicted).</summary>
    public int MaxConnectionsPerDevice { get; set; } = DefaultMaxConnectionsPerDevice;

    /// <summary>SEC-11: maximum incoming SignalR message size in bytes (hub is server-push-only).</summary>
    public long MaximumReceiveMessageSizeBytes { get; set; } = DefaultMaximumReceiveMessageSizeBytes;

    public bool HasRedisBackplane => !string.IsNullOrWhiteSpace(RedisConnectionString);

    public string GetNormalizedChannelPrefix()
    {
        var trimmed = RedisChannelPrefix?.Trim();
        return string.IsNullOrEmpty(trimmed) ? DefaultRedisChannelPrefix : trimmed;
    }

    public int GetNormalizedMaxConnectionsPerDevice() =>
        Math.Max(1, MaxConnectionsPerDevice);

    public long GetNormalizedMaximumReceiveMessageSizeBytes() =>
        MaximumReceiveMessageSizeBytes > 0
            ? MaximumReceiveMessageSizeBytes
            : DefaultMaximumReceiveMessageSizeBytes;
}
