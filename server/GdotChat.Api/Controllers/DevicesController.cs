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
    private readonly ISealedSenderService _sealedSenderService;

    public DevicesController(
        IDeviceService deviceService,
        ISealedSenderService sealedSenderService)
    {
        _deviceService = deviceService;
        _sealedSenderService = sealedSenderService;
    }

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
    public async Task<ActionResult<IReadOnlyList<OwnDeviceSummaryDto>>> ListMyDevicesAsync(CancellationToken ct) =>
        Ok(await _deviceService.ListDevicesForUserAsync(User.GetUserId(), ct));

    /// <summary>Round 6: register/rotate this device's sealed-delivery access key hash and policy.</summary>
    [RequireActiveDevice]
    [HttpPut("me/delivery-access")]
    public async Task<IActionResult> UpdateDeliveryAccessAsync(
        [FromBody] UpdateDeliveryAccessRequest request,
        CancellationToken ct)
    {
        await _sealedSenderService.UpdateDeviceDeliveryAccessAsync(User.GetDeviceId(), request, ct);
        return NoContent();
    }

    /// <summary>Round 6: read this device's sealed-delivery configuration.</summary>
    [HttpGet("me/delivery-access")]
    public async Task<ActionResult<DeliveryAccessStatusDto>> GetDeliveryAccessAsync(CancellationToken ct) =>
        Ok(await _sealedSenderService.GetDeviceDeliveryAccessAsync(User.GetDeviceId(), ct));
}
