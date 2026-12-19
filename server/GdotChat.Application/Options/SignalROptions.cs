namespace GdotChat.Application.Options;

/// <summary>
/// PERF-04: optional Redis backplane for SignalR and cross-node device disconnect broadcasts.
/// When <see cref="RedisConnectionString"/> is null or whitespace (default), SignalR runs in-memory
/// with zero external Redis dependency.
/// </summary>
public sealed class SignalROptions
{
    public const string SectionName = "SignalR";
    public const string DefaultRedisChannelPrefix = "gdotchat";

    public string? RedisConnectionString { get; set; }
    public string RedisChannelPrefix { get; set; } = DefaultRedisChannelPrefix;

    public bool HasRedisBackplane => !string.IsNullOrWhiteSpace(RedisConnectionString);

    public string GetNormalizedChannelPrefix()
    {
        var trimmed = RedisChannelPrefix?.Trim();
        return string.IsNullOrEmpty(trimmed) ? DefaultRedisChannelPrefix : trimmed;
    }
}
