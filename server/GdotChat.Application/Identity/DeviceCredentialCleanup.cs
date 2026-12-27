using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;

namespace GdotChat.Application.Identity;

/// <summary>
/// SEC-110 / SEC-112: shared teardown of sealed-sender delivery credentials and prekeys for devices
/// that are no longer usable (revoked, vetoed, or logged out). Callers run this inside their own transaction.
/// </summary>
internal static class DeviceCredentialCleanup
{
    /// <summary>Clears the delivery-key hash and the allow-unidentified flag on a tracked device row.</summary>
    public static void ClearDeliveryCredentialColumns(Device device)
    {
        device.DeliveryAccessKeyHash = null;
        device.AllowUnidentifiedFromAnyone = false;
    }

    /// <summary>Deletes every OneTimePreKey, KyberPreKey, and SignedPreKey row of the given devices only.</summary>
    public static async Task DeletePreKeysAsync(DbContext db, IReadOnlyCollection<Guid> deviceIds, CancellationToken ct)
    {
        if (deviceIds.Count == 0) return;
        await db.Set<OneTimePreKey>().Where(k => deviceIds.Contains(k.DeviceId)).ExecuteDeleteAsync(ct);
        await db.Set<KyberPreKey>().Where(k => deviceIds.Contains(k.DeviceId)).ExecuteDeleteAsync(ct);
        await db.Set<SignedPreKey>().Where(k => deviceIds.Contains(k.DeviceId)).ExecuteDeleteAsync(ct);
    }
}
