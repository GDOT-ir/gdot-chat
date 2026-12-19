using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;

namespace GdotChat.Infrastructure.Hubs;

[Authorize(Policy = "scope:messages")]
public class MessageRelayHub : Hub
{
    /// <summary>
    /// Matches <c>RequireActiveDeviceAttribute.PendingClaim</c> added by JwtBearer OnTokenValidated
    /// for not-yet-activated pending devices (SEC-11).
    /// </summary>
    public const string PendingDeviceClaim = "gdot_device_pending";

    private readonly DeviceConnectionRegistry _registry;

    public MessageRelayHub(DeviceConnectionRegistry registry) => _registry = registry;

    public override async Task OnConnectedAsync()
    {
        // SEC-11: pending devices cannot hold live message-relay sockets until activated.
        if (Context.User?.HasClaim(PendingDeviceClaim, "1") == true)
        {
            Context.Abort();
            return;
        }

        var deviceId = Context.User?.FindFirst("device_id")?.Value;
        if (!string.IsNullOrEmpty(deviceId))
        {
            _registry.Add(deviceId, Context);
            await Groups.AddToGroupAsync(Context.ConnectionId, $"device:{deviceId}");
        }

        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        var deviceId = Context.User?.FindFirst("device_id")?.Value;
        if (!string.IsNullOrEmpty(deviceId))
        {
            _registry.Remove(deviceId, Context.ConnectionId);
            await Groups.RemoveFromGroupAsync(Context.ConnectionId, $"device:{deviceId}");
        }

        await base.OnDisconnectedAsync(exception);
    }
}
