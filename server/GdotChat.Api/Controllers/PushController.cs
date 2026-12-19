using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Round 5: optional push token registration and end-to-end push reachability probe.
/// When FCM is not configured (the default), /v1/push/probe immediately reports
/// <c>fcmConfigured: false</c> so clients switch to the direct foreground-service WebSocket.
/// </summary>
[Authorize(Policy = ScopePolicies.Devices)]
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

    public sealed record SetPushTokenRequest(string? Token);

    public sealed record PushProbeResponse(
        bool FcmConfigured,
        bool FcmReachable,
        string? Reason,
        string? ProbeId);

    [HttpPut("v1/devices/me/push-token")]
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

        await _tokenStore.SetTokenAsync(deviceId, token, ct);
        return NoContent();
    }

    [HttpPost("v1/push/probe")]
    public async Task<ActionResult<PushProbeResponse>> ProbeAsync(CancellationToken ct)
    {
        if (!_dispatcher.IsConfigured)
        {
            return Ok(new PushProbeResponse(
                FcmConfigured: false,
                FcmReachable: false,
                Reason: "fcm_not_configured",
                ProbeId: null));
        }

        var deviceId = User.GetDeviceId();
        var token = await _tokenStore.GetTokenAsync(deviceId, ct);
        if (string.IsNullOrWhiteSpace(token))
        {
            return Ok(new PushProbeResponse(
                FcmConfigured: true,
                FcmReachable: false,
                Reason: "no_push_token",
                ProbeId: null));
        }

        var probeId = Guid.NewGuid().ToString("N");
        var result = await _dispatcher.SendProbeAsync(token, probeId, ct);
        return Ok(new PushProbeResponse(
            FcmConfigured: true,
            FcmReachable: result.Delivered,
            Reason: result.Delivered ? null : (result.Reason ?? "server_fcm_unreachable"),
            ProbeId: result.Delivered ? probeId : null));
    }
}
