namespace GdotChat.Domain.Enums;

/// <summary>Device lifecycle from the signed device list (Phase 1). Legacy devices are Active.</summary>
public enum DeviceState
{
    Pending = 1,
    Active = 2,
    Vetoed = 3,
    Revoked = 4,
    /// <summary>Server-side destructive logout without a signed self-removal (step 11 replaces IsActive=false).</summary>
    LoggedOut = 5,
}
