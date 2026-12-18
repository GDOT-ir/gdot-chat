using GdotChat.Application.Interfaces;

namespace GdotChat.Infrastructure.Push;

/// <summary>
/// Default Round 5 push dispatcher: makes zero outbound network calls.
/// Clients in Auto mode detect this via /v1/server/info or /v1/push/probe and
/// automatically use the direct foreground-service WebSocket.
/// </summary>
public sealed class NoOpPushDispatcher : IPushDispatcher
{
    public bool IsConfigured => false;

    public Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default) =>
        Task.FromResult(new PushDispatchResult(false, "fcm_not_configured"));

    public Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default) =>
        Task.FromResult(new PushDispatchResult(false, "fcm_not_configured"));
}
