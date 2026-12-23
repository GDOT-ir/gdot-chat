using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Options;
using Microsoft.Extensions.Logging;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// Shared key normalization, SHA-256 key hashing, and throttled fallback logging helpers
/// for PERF-12 Redis-backed federation and mesh state.
/// </summary>
internal static class RedisFederationKeyHelper
{
    public const string DefaultKeyPrefix = "gdot:fed:";
    private static readonly long WarningIntervalMs = (long)TimeSpan.FromSeconds(30).TotalMilliseconds;

    public static string NormalizePrefix(string? keyPrefix)
    {
        if (string.IsNullOrWhiteSpace(keyPrefix))
            return DefaultKeyPrefix;
        var trimmed = keyPrefix.Trim();
        return trimmed.EndsWith(':') ? trimmed : trimmed + ":";
    }

    public static string NormalizeDomain(string domain) =>
        FederationDomain.TryNormalize(domain, out var normalized)
            ? normalized
            : domain.Trim().ToLowerInvariant();

    public static string HashHex(string value) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value))).ToLowerInvariant();

    public static string? TruncateError(string? error, int maxChars = 256)
    {
        if (string.IsNullOrEmpty(error))
            return null;
        return error.Length <= maxChars ? error : error[..maxChars];
    }

    public static bool ShouldLogFallback(ref long lastWarningUnixMs, DateTimeOffset now)
    {
        var nowMs = now.ToUnixTimeMilliseconds();
        var prev = Interlocked.Read(ref lastWarningUnixMs);
        if (nowMs - prev < WarningIntervalMs)
            return false;
        return Interlocked.CompareExchange(ref lastWarningUnixMs, nowMs, prev) == prev;
    }

    public static void LogThrottledWarning(
        ILogger logger,
        ref long lastWarningUnixMs,
        DateTimeOffset now,
        Exception ex,
        string component,
        string action)
    {
        if (!ShouldLogFallback(ref lastWarningUnixMs, now))
            return;

        logger.LogWarning(
            ex,
            "Redis unavailable in {Component}; {Action}.",
            component,
            action);
    }
}
