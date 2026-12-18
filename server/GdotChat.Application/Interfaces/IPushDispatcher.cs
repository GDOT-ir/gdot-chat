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
/// Stores optional per-device push tokens in memory. Cleared when a user switches to Direct/Intranet
/// mode, signs out, or triggers duress wipe.
/// </summary>
public interface IPushTokenStore
{
    void SetToken(Guid deviceId, string token);
    void ClearToken(Guid deviceId);
    string? GetToken(Guid deviceId);
}
