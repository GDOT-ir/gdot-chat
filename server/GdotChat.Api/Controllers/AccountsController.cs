using GdotChat.Api.Authorization;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Phase 1 MIK accounts and signed device lists.
/// Submissions are unauthenticated on purpose: the MIK / device-key signatures are the authentication.
/// </summary>
[ApiController]
[Route("v1/accounts")]
public class AccountsController : ControllerBase
{
    private readonly IDeviceListService _lists;

    public AccountsController(IDeviceListService lists) => _lists = lists;

    [AllowAnonymous]
    [EnableRateLimiting("auth-register")]
    [HttpPost]
    public async Task<ActionResult<CreateAccountResult>> CreateAsync([FromBody] CreateAccountRequest request, CancellationToken ct)
    {
        var result = await _lists.CreateAccountAsync(request, ct);
        return Created(string.Empty, result);
    }

    /// <summary>Rate-limited pre-check so the app can reject a taken name before showing the 24 words.</summary>
    [AllowAnonymous]
    [EnableRateLimiting("username-check")]
    [HttpGet("username-available")]
    public async Task<ActionResult<UsernameAvailabilityDto>> UsernameAvailableAsync([FromQuery] string? username, CancellationToken ct) =>
        Ok(await _lists.UsernameAvailableAsync(username, ct));

    /// <summary>Step 10: account recovery on a new phone starts here (MIK public key from the 24 words).</summary>
    [AllowAnonymous]
    [EnableRateLimiting("auth-login")]
    [HttpGet("recovery")]
    public async Task<ActionResult<RecoveryLookupDto>> RecoveryLookupAsync([FromQuery] string? mik, CancellationToken ct) =>
        Ok(await _lists.LookupByMikAsync(mik, ct));

    [AllowAnonymous]
    [EnableRateLimiting("auth-login")]
    [HttpPost("{userId:guid}/device-lists")]
    public async Task<ActionResult<SubmitDeviceListResult>> SubmitAsync(
        Guid userId,
        [FromBody] SubmitDeviceListRequest request,
        CancellationToken ct) =>
        Ok(await _lists.SubmitAsync(userId, request, ct));

    [Authorize(Policy = ScopePolicies.Users)]
    [HttpGet("{userId:guid}/device-lists")]
    public async Task<ActionResult<IReadOnlyList<StoredDeviceListDto>>> GetAsync(
        Guid userId,
        [FromQuery] long fromVersion = 1,
        [FromQuery] int limit = 100,
        CancellationToken ct = default) =>
        Ok(await _lists.GetListsAsync(userId, fromVersion, limit, ct));
}
