using GdotChat.Application.Identity;

namespace GdotChat.Application.Federation;

public sealed record ResolvedDeviceList(
    long Version,
    long IssuedAtMs,
    byte[] ListHash,
    byte[] Body,
    DeviceList Decoded);

public sealed record DeviceListResolutionResult(
    bool Ok,
    int StatusCode,
    string? ErrorCode,
    string? Detail,
    IReadOnlyList<ResolvedDeviceList>? Lists)
{
    public static DeviceListResolutionResult Success(IReadOnlyList<ResolvedDeviceList> lists) =>
        new(true, 200, null, null, lists);

    public static DeviceListResolutionResult Fail(int statusCode, string errorCode, string? detail = null) =>
        new(false, statusCode, errorCode, detail, null);
}

/// <summary>
/// Resolves and cryptographically verifies (MIK/DSK cert chain + optional KT proof) a remote
/// user's signed device-list chain from their home server. Never returns unverified lists.
/// </summary>
public interface IRemoteDeviceListResolver
{
    Task<DeviceListResolutionResult> ResolveAsync(
        Guid userId,
        string serverDomain,
        CancellationToken ct = default);
}
