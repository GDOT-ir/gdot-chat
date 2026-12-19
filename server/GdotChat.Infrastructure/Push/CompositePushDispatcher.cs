using GdotChat.Application.Interfaces;

namespace GdotChat.Infrastructure.Push;

/// <summary>
/// FEAT-04: routes content-free wake-up and probe pushes to FCM (Android) or APNs (iOS)
/// based on the device's registered <see cref="PushPlatforms"/> value.
/// </summary>
public sealed class CompositePushDispatcher : IPushDispatcher, IDisposable
{
    private readonly IPushDispatcher? _fcm;
    private readonly IPushDispatcher? _apns;

    public CompositePushDispatcher(IPushDispatcher? fcm, IPushDispatcher? apns)
    {
        _fcm = fcm;
        _apns = apns;
    }

    public bool IsConfigured =>
        (_fcm?.IsConfigured ?? false) || (_apns?.IsConfigured ?? false);

    public bool IsPlatformConfigured(string platform)
    {
        var normalized = PushPlatforms.Normalize(platform);
        return normalized switch
        {
            PushPlatforms.Apns => _apns?.IsConfigured ?? false,
            PushPlatforms.Fcm => _fcm?.IsConfigured ?? false,
            _ => false,
        };
    }

    public Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default) =>
        SendWakeAsync(token, PushPlatforms.Fcm, ct);

    public Task<PushDispatchResult> SendWakeAsync(string token, string platform, CancellationToken ct = default)
    {
        var normalized = PushPlatforms.Normalize(platform);
        return normalized switch
        {
            PushPlatforms.Apns => _apns is { IsConfigured: true }
                ? _apns.SendWakeAsync(token, ct)
                : Task.FromResult(new PushDispatchResult(false, "apns_not_configured")),
            PushPlatforms.Fcm => _fcm is { IsConfigured: true }
                ? _fcm.SendWakeAsync(token, ct)
                : Task.FromResult(new PushDispatchResult(false, "fcm_not_configured")),
            _ => Task.FromResult(new PushDispatchResult(false, "invalid_push_platform")),
        };
    }

    public Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default) =>
        SendProbeAsync(token, probeId, PushPlatforms.Fcm, ct);

    public Task<PushDispatchResult> SendProbeAsync(string token, string probeId, string platform, CancellationToken ct = default)
    {
        var normalized = PushPlatforms.Normalize(platform);
        return normalized switch
        {
            PushPlatforms.Apns => _apns is { IsConfigured: true }
                ? _apns.SendProbeAsync(token, probeId, ct)
                : Task.FromResult(new PushDispatchResult(false, "apns_not_configured")),
            PushPlatforms.Fcm => _fcm is { IsConfigured: true }
                ? _fcm.SendProbeAsync(token, probeId, ct)
                : Task.FromResult(new PushDispatchResult(false, "fcm_not_configured")),
            _ => Task.FromResult(new PushDispatchResult(false, "invalid_push_platform")),
        };
    }

    public void Dispose()
    {
        (_fcm as IDisposable)?.Dispose();
        (_apns as IDisposable)?.Dispose();
    }
}
