using System.Globalization;
using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Mapping;
using GdotChat.Application.Security;
using GdotChat.Domain.Exceptions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

[Authorize(Policy = ScopePolicies.Users)]
[RequireActiveDevice]
[ApiController]
[Route("v1/users")]
public class UsersController : ControllerBase
{
    private readonly IUserService _userService;
    private readonly IDeviceService _deviceService;
    private readonly IPreKeyBundleRateLimiter _preKeyBundleRateLimiter;
    private readonly ISealedSenderService _sealedSenderService;

    public UsersController(
        IUserService userService,
        IDeviceService deviceService,
        IPreKeyBundleRateLimiter preKeyBundleRateLimiter,
        ISealedSenderService sealedSenderService)
    {
        _userService = userService;
        _deviceService = deviceService;
        _preKeyBundleRateLimiter = preKeyBundleRateLimiter;
        _sealedSenderService = sealedSenderService;
    }

    [EnableRateLimiting("users-search")]
    [HttpGet("search")]
    public async Task<ActionResult<IReadOnlyList<UserSummaryDto>>> SearchAsync(
        [FromQuery] string q,
        [FromQuery] int limit = 20,
        CancellationToken ct = default) =>
        Ok(await _userService.SearchByUsernameAsync(q, limit, ct));

    [EnableRateLimiting("profile-read")]
    [HttpGet("{userId:guid}")]
    public async Task<ActionResult<UserSummaryDto>> GetProfileAsync(Guid userId, CancellationToken ct)
    {
        var user = await _userService.GetByIdAsync(userId, ct);
        return Ok(DtoMapper.ToDto(user));
    }

    /// <summary>
    /// Round 6: discover which deliverable devices of a user support sealed sender and whether
    /// they accept unidentified sends from anyone. Never exposes delivery access key hashes.
    /// Clients intersect these ids with their MIK-verified device list.
    /// </summary>
    [EnableRateLimiting("profile-read")]
    [HttpGet("{userId:guid}/sealed-capabilities")]
    public async Task<ActionResult<IReadOnlyList<DeviceSealedCapabilityDto>>> GetSealedCapabilitiesAsync(
        Guid userId,
        CancellationToken ct) =>
        Ok(await _sealedSenderService.GetUserSealedCapabilitiesAsync(userId, ct));

    [Authorize(Policy = ScopePolicies.Prekeys)]
    [RequireActiveDevice]
    [EnableRateLimiting("prekey-fetch")]
    [HttpGet("{userId:guid}/devices/{deviceId:guid}/prekey-bundle")]
    public async Task<ActionResult<PreKeyBundleDto>> GetPreKeyBundleAsync(
        Guid userId,
        Guid deviceId,
        CancellationToken ct)
    {
        // SEC-33: verify user/device exists and is deliverable before creating per-target limiter state.
        // Returns the exact same DeviceNotFoundException (404) as GetPreKeyBundleAsync (no new oracle).
        if (!await _deviceService.IsDeliverableDeviceAsync(userId, deviceId, ct))
            throw new DeviceNotFoundException();

        if (!_preKeyBundleRateLimiter.TryAcquireTarget(userId, deviceId, out var retryAfter))
        {
            Response.Headers.RetryAfter = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds)).ToString(CultureInfo.InvariantCulture);
            return StatusCode(StatusCodes.Status429TooManyRequests);
        }

        return Ok(await _deviceService.GetPreKeyBundleAsync(userId, deviceId, ct));
    }
}
