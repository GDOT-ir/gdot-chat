namespace GdotChat.Application.DTOs;

public record PreKeyBundleListItemDto(Guid DeviceId, string DeviceName, PreKeyBundleDto? Bundle);

public record UserDevicesPreKeyBundlesDto(
    Guid UserId,
    IReadOnlyList<DeviceSummaryDto> Devices);
