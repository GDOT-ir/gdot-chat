using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace GdotChat.Api.Controllers;

[Authorize(Policy = ScopePolicies.Devices)]
[ApiController]
[Route("v1/devices")]
public class DevicesController : ControllerBase
{
    private readonly IDeviceService _deviceService;

    public DevicesController(IDeviceService deviceService) => _deviceService = deviceService;

    [Authorize(Policy = ScopePolicies.Prekeys)]
    [HttpPut("{deviceId:guid}/prekeys")]
    public async Task<IActionResult> UploadPreKeysAsync(
        Guid deviceId,
        [FromBody] UploadPreKeysRequest request,
        CancellationToken ct)
    {
        var callerDeviceId = User.GetDeviceId();
        await _deviceService.UploadPreKeysAsync(callerDeviceId, deviceId, request, ct);
        return NoContent();
    }

    /// <summary>List devices belonging to the authenticated user.</summary>
    [HttpGet("me")]
    public async Task<ActionResult<IReadOnlyList<DeviceSummaryDto>>> ListMyDevicesAsync(CancellationToken ct) =>
        Ok(await _deviceService.ListDevicesForUserAsync(User.GetUserId(), ct));
}
