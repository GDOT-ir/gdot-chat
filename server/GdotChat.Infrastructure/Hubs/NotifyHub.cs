using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;

namespace GdotChat.Infrastructure.Hubs;

/// <summary>
/// N4-09 Option 3: dedicated server-push-only hub for locked-app background wake alerts.
/// Accepts ONLY tokens carrying the narrow <c>notify</c> scope, exposes zero client-invocable
/// hub methods, and registers connections in <see cref="DeviceConnectionRegistry"/> so logout
/// and device removal terminate background sockets immediately alongside foreground sockets.
/// </summary>
[Authorize(Policy = "scope:notify")]
public class NotifyHub : Hub
{
    private readonly DeviceConnectionRegistry _registry;

    public NotifyHub(DeviceConnectionRegistry registry) => _registry = registry;

    public override async Task OnConnectedAsync()
    {
        // SEC-11: pending devices cannot hold live sockets until activated.
        if (Context.User?.HasClaim(MessageRelayHub.PendingDeviceClaim, "1") == true)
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
