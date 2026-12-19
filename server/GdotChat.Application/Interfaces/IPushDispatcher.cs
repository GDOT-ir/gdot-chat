namespace GdotChat.Application.Interfaces;

public sealed record PushDispatchResult(bool Delivered, string? Reason = null);

public static class PushPlatforms
{
    public const string Fcm = "fcm";
    public const string Apns = "apns";

    /// <summary>
    /// Normalizes a client-supplied push platform. Null/whitespace defaults to <see cref="Fcm"/>
    /// for backward compatibility with existing Android clients. Returns null for unknown platforms.
    /// </summary>
    public static string? Normalize(string? platform)
    {
        if (string.IsNullOrWhiteSpace(platform))
            return Fcm;

        return platform.Trim().ToLowerInvariant() switch
        {
            Fcm => Fcm,
            Apns => Apns,
            _ => null,
        };
    }
}

public sealed record PushRegistration(string Token, string Platform);

/// <summary>
/// Round 5 / FEAT-04: optional content-free wake-up push dispatcher (defaults to <c>NoOpPushDispatcher</c>).
/// Supports FCM (Android) and APNs (iOS) routing. Never carries sender IDs, group names, or message content.
/// </summary>
public interface IPushDispatcher
{
    bool IsConfigured { get; }

    bool IsPlatformConfigured(string platform) => IsConfigured;

    Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default);

    Task<PushDispatchResult> SendWakeAsync(string token, string platform, CancellationToken ct = default) =>
        SendWakeAsync(token, ct);

    Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default);

    Task<PushDispatchResult> SendProbeAsync(string token, string probeId, string platform, CancellationToken ct = default) =>
        SendProbeAsync(token, probeId, ct);
}

/// <summary>
/// PERF-04 / FEAT-04: stores optional per-device push tokens and platforms (persisted in PostgreSQL in production).
/// Cleared when a user switches to Direct/Intranet mode, signs out, has their device revoked/vetoed,
/// or triggers duress wipe.
/// </summary>
public interface IPushTokenStore
{
    Task SetTokenAsync(Guid deviceId, string token, string platform = PushPlatforms.Fcm, CancellationToken ct = default);
    Task ClearTokenAsync(Guid deviceId, CancellationToken ct = default);
    Task<string?> GetTokenAsync(Guid deviceId, CancellationToken ct = default);
    Task<PushRegistration?> GetRegistrationAsync(Guid deviceId, CancellationToken ct = default);
    Task<IReadOnlyDictionary<Guid, string>> GetTokensAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default);
    Task<IReadOnlyDictionary<Guid, PushRegistration>> GetRegistrationsAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default);
}
