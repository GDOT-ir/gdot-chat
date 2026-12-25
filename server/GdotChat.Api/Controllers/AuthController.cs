using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Api.Authorization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

[ApiController]
[Route("v1/auth")]
public class AuthController : ControllerBase
{
    private readonly IAuthService _authService;

    public AuthController(IAuthService authService) => _authService = authService;

    [AllowAnonymous]
    [EnableRateLimiting("auth-refresh")]
    [HttpPost("refresh")]
    public async Task<ActionResult<AuthResultDto>> RefreshAsync(
        [FromBody] RefreshRequest request,
        CancellationToken ct) =>
        Ok(await _authService.RefreshAsync(request.RefreshToken, ct));

    /// <summary>Phase 1 step 6 (SEC-08): a single-use challenge for one device.</summary>
    [AllowAnonymous]
    [EnableRateLimiting("auth-login")]
    [HttpPost("challenge")]
    public async Task<ActionResult<LoginChallengeDto>> CreateChallengeAsync(
        [FromBody] CreateChallengeRequest request,
        CancellationToken ct) =>
        Ok(await _authService.CreateChallengeAsync(request.DeviceId, ct));

    /// <summary>Phase 1 step 6: tokens for a challenge signed with the identity key (XEdDSA) AND the DSK (P-256).</summary>
    [AllowAnonymous]
    [EnableRateLimiting("auth-login")]
    [HttpPost("verify")]
    public async Task<ActionResult<AuthResultDto>> VerifyChallengeAsync(
        [FromBody] VerifyChallengeRequest request,
        CancellationToken ct) =>
        Ok(await _authService.VerifyChallengeAsync(request, ct));

    /// <summary>
    /// Destructive logout of the calling device (SEC-04): revokes its refresh-token family,
    /// deactivates the device and closes its SignalR connections. Idempotent.
    /// </summary>
    [Authorize]
    [EnableRateLimiting("auth-session")]
    [HttpPost("logout")]
    public async Task<IActionResult> LogoutAsync(CancellationToken ct)
    {
        await _authService.LogoutDeviceAsync(User.GetUserId(), User.GetDeviceId(), ct);
        return NoContent();
    }

    /// <summary>
    /// N4-09 Option 3: mint a fresh narrow-scope (notify-only) token for background wake delivery.
    /// Requires a full-session token (scope:session); notify-only tokens are rejected with 403.
    /// </summary>
    [Authorize(Policy = ScopePolicies.Session)]
    [EnableRateLimiting("auth-session")]
    [HttpPost("notify-token")]
    public async Task<ActionResult<NotifyTokenDto>> IssueNotifyTokenAsync(CancellationToken ct) =>
        Ok(await _authService.IssueNotifyTokenAsync(User.GetUserId(), User.GetDeviceId(), ct));
}
