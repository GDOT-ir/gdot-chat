namespace GdotChat.Application.Interfaces;

public sealed record PushDispatchResult(bool Delivered, string? Reason = null);

/// <summary>
/// Round 5: optional content-free wake-up push dispatcher (defaults to <c>NoOpPushDispatcher</c>).
/// Never carries sender IDs, group names, or message content — only wake-up or probe ticks.
/// </summary>
public interface IPushDispatcher
{
    bool IsConfigured { get; }

    Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default);

    Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default);
}

/// <summary>
/// PERF-04: stores optional per-device push tokens (persisted in PostgreSQL in production).
/// Cleared when a user switches to Direct/Intranet mode, signs out, has their device revoked/vetoed,
/// or triggers duress wipe.
/// </summary>
public interface IPushTokenStore
{
    Task SetTokenAsync(Guid deviceId, string token, CancellationToken ct = default);
    Task ClearTokenAsync(Guid deviceId, CancellationToken ct = default);
    Task<string?> GetTokenAsync(Guid deviceId, CancellationToken ct = default);
    Task<IReadOnlyDictionary<Guid, string>> GetTokensAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default);
}
