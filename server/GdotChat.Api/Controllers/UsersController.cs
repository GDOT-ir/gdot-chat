using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Mapping;
using GdotChat.Application.Security;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

[Authorize(Policy = ScopePolicies.Users)]
[ApiController]
[Route("v1/users")]
public class UsersController : ControllerBase
{
    private readonly IUserService _userService;
    private readonly IDeviceService _deviceService;
    private readonly IPreKeyBundleRateLimiter _preKeyBundleRateLimiter;

    public UsersController(
        IUserService userService,
        IDeviceService deviceService,
        IPreKeyBundleRateLimiter preKeyBundleRateLimiter)
    {
        _userService = userService;
        _deviceService = deviceService;
        _preKeyBundleRateLimiter = preKeyBundleRateLimiter;
    }

    [EnableRateLimiting("users-search")]
    [HttpGet("search")]
    public async Task<ActionResult<IReadOnlyList<UserSummaryDto>>> SearchAsync(
        [FromQuery] string q,
        [FromQuery] int limit = 20,
        CancellationToken ct = default) =>
        Ok(await _userService.SearchByUsernameAsync(q, limit, ct));

    [HttpGet("{userId:guid}")]
    public async Task<ActionResult<UserSummaryDto>> GetProfileAsync(Guid userId, CancellationToken ct)
    {
        var user = await _userService.GetByIdAsync(userId, ct);
        return Ok(DtoMapper.ToDto(user));
    }

    // SEC-11 / Phase 1 step 9: GET v1/users/{id}/devices is gone. Clients learn a contact's devices
    // only from the signed, MIK-pinned device-list chain (GET v1/accounts/{id}/device-lists), so the
    // server can no longer slip in a device the account never signed.

    [Authorize(Policy = ScopePolicies.Prekeys)]
    [RequireActiveDevice]
    [HttpGet("{userId:guid}/devices/{deviceId:guid}/prekey-bundle")]
    public async Task<ActionResult<PreKeyBundleDto>> GetPreKeyBundleAsync(
        Guid userId,
        Guid deviceId,
        CancellationToken ct)
    {
        var callerUserId = User.GetUserId().ToString("D");
        if (!_preKeyBundleRateLimiter.TryAcquire(callerUserId, userId, deviceId))
            return StatusCode(StatusCodes.Status429TooManyRequests);

        return Ok(await _deviceService.GetPreKeyBundleAsync(userId, deviceId, ct));
    }
}
