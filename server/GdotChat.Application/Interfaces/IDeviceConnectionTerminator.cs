namespace GdotChat.Application.Interfaces;

/// <summary>Closes every live realtime (SignalR) connection that belongs to a device.</summary>
public interface IDeviceConnectionTerminator
{
    /// <returns>Number of connections that were aborted.</returns>
    int DisconnectDevice(Guid deviceId);
}
