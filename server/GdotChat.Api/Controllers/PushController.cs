using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Round 5 / FEAT-04: optional push token registration (FCM & APNs) and end-to-end push reachability probe.
/// When neither FCM nor APNs is configured (the default), /v1/push/probe immediately reports
/// <c>fcmConfigured: false</c> so clients switch to direct WebSocket / background sync.
/// </summary>
[Authorize(Policy = ScopePolicies.Devices)]
[RequireActiveDevice]
[ApiController]
public sealed class PushController : ControllerBase
{
    private readonly IPushDispatcher _dispatcher;
    private readonly IPushTokenStore _tokenStore;

    public PushController(IPushDispatcher dispatcher, IPushTokenStore tokenStore)
    {
        _dispatcher = dispatcher;
        _tokenStore = tokenStore;
    }

    public sealed record SetPushTokenRequest(string? Token, string? Platform = null);

    public sealed record PushProbeResponse(
        bool FcmConfigured,
        bool FcmReachable,
        string? Reason,
        string? ProbeId,
        string? Platform = null,
        bool? PushConfigured = null,
        bool? PushReachable = null);

    [HttpPut("v1/devices/me/push-token")]
    [EnableRateLimiting("push-token")]
    public async Task<IActionResult> SetMyPushTokenAsync(
        [FromBody] SetPushTokenRequest? request,
        CancellationToken ct)
    {
        var deviceId = User.GetDeviceId();
        var token = request?.Token?.Trim();
        if (string.IsNullOrEmpty(token))
        {
            await _tokenStore.ClearTokenAsync(deviceId, ct);
            return NoContent();
        }

        if (token.Length > 4096)
            return BadRequest(new { error = "INVALID_PUSH_TOKEN" });

        var platform = PushPlatforms.Normalize(request?.Platform);
        if (platform is null)
            return BadRequest(new { error = "INVALID_PUSH_PLATFORM" });

        await _tokenStore.SetTokenAsync(deviceId, token, platform, ct);
        return NoContent();
    }

    [HttpPost("v1/push/probe")]
    [EnableRateLimiting("push-probe")]
    public async Task<ActionResult<PushProbeResponse>> ProbeAsync(CancellationToken ct)
    {
        if (!_dispatcher.IsConfigured)
        {
            return Ok(new PushProbeResponse(
                FcmConfigured: false,
                FcmReachable: false,
                Reason: "fcm_not_configured",
                ProbeId: null,
                Platform: null,
                PushConfigured: false,
                PushReachable: false));
        }

        var deviceId = User.GetDeviceId();
        var registration = await _tokenStore.GetRegistrationAsync(deviceId, ct);
        if (registration is null || string.IsNullOrWhiteSpace(registration.Token))
        {
            return Ok(new PushProbeResponse(
                FcmConfigured: _dispatcher.IsPlatformConfigured(PushPlatforms.Fcm),
                FcmReachable: false,
                Reason: "no_push_token",
                ProbeId: null,
                Platform: null,
                PushConfigured: true,
                PushReachable: false));
        }

        if (!_dispatcher.IsPlatformConfigured(registration.Platform))
        {
            return Ok(new PushProbeResponse(
                FcmConfigured: _dispatcher.IsPlatformConfigured(PushPlatforms.Fcm),
                FcmReachable: false,
                Reason: $"{registration.Platform}_not_configured",
                ProbeId: null,
                Platform: registration.Platform,
                PushConfigured: false,
                PushReachable: false));
        }

        var probeId = Guid.NewGuid().ToString("N");
        var result = await _dispatcher.SendProbeAsync(registration.Token, probeId, registration.Platform, ct);
        var defaultFailureReason = registration.Platform == PushPlatforms.Apns
            ? "server_apns_unreachable"
            : "server_fcm_unreachable";

        return Ok(new PushProbeResponse(
            FcmConfigured: registration.Platform == PushPlatforms.Fcm
                ? true
                : _dispatcher.IsPlatformConfigured(PushPlatforms.Fcm),
            FcmReachable: result.Delivered,
            Reason: result.Delivered ? null : (result.Reason ?? defaultFailureReason),
            ProbeId: result.Delivered ? probeId : null,
            Platform: registration.Platform,
            PushConfigured: true,
            PushReachable: result.Delivered));
    }
}
