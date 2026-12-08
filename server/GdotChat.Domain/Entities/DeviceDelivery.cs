using System.Linq.Expressions;
using GdotChat.Domain.Enums;

namespace GdotChat.Domain.Entities;

/// <summary>
/// Which devices may receive anything (decision 2026-12-06 (1)): a PENDING device gets no 1:1 or
/// group messages, no sender keys, no session resets and its prekey bundle is not served, until it
/// is activated (by a later list, or by time once ActivatesAt has passed). Vetoed / revoked /
/// logged-out devices never receive anything.
/// </summary>
public static class DeviceDelivery
{
    /// <summary>Not vetoed, revoked or logged out (replaces the step-11-dropped IsActive flag).</summary>
    public static Expression<Func<Device, bool>> Live =>
        d => d.State == DeviceState.Active || d.State == DeviceState.Pending;

    public static bool IsLive(Device d) => d.State is DeviceState.Active or DeviceState.Pending;

    public static Expression<Func<Device, bool>> Deliverable(DateTimeOffset now) =>
        d => d.State == DeviceState.Active
             || (d.State == DeviceState.Pending && d.ActivatesAt != null && d.ActivatesAt <= now);

    public static bool IsDeliverable(Device d, DateTimeOffset now) =>
        d.State == DeviceState.Active
        || (d.State == DeviceState.Pending && d.ActivatesAt is { } at && at <= now);

    /// <summary>A pending device that has not activated yet (may log in, may not talk to anyone).</summary>
    public static bool IsPendingNotYetActive(Device d, DateTimeOffset now) =>
        d.State == DeviceState.Pending && !(d.ActivatesAt is { } at && at <= now);
}
