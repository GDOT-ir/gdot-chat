namespace GdotChat.Domain.Enums;

/// <summary>Where the device-signing key lives (same codes as the device-list wire format).</summary>
public enum DeviceHardwareLevel
{
    SecureEnclave = 1,
    StrongBox = 2,
    Tee = 3,
    Software = 4,
}
