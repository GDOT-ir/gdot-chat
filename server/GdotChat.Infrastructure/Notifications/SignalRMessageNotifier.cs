using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Infrastructure.Hubs;
using Microsoft.AspNetCore.SignalR;

namespace GdotChat.Infrastructure.Notifications;

public class SignalRMessageNotifier : IMessageNotifier
{
    private readonly IHubContext<MessageRelayHub> _hubContext;
    private readonly IHubContext<NotifyHub>? _notifyHubContext;
    private readonly IPushDispatcher _pushDispatcher;
    private readonly IPushTokenStore _pushTokenStore;

    public SignalRMessageNotifier(
        IHubContext<MessageRelayHub> hubContext,
        IPushDispatcher pushDispatcher,
        IPushTokenStore pushTokenStore,
        IHubContext<NotifyHub>? notifyHubContext = null)
    {
        _hubContext = hubContext;
        _pushDispatcher = pushDispatcher;
        _pushTokenStore = pushTokenStore;
        _notifyHubContext = notifyHubContext;
    }

    public async Task NotifyEnvelopeAvailableAsync(
        Guid recipientDeviceId,
        Guid envelopeId,
        CancellationToken ct = default)
    {
        var group = DeviceGroup(recipientDeviceId);
        var relayTask = _hubContext.Clients
            .Group(group)
            .SendAsync("EnvelopeAvailable", new EnvelopeAvailablePayload(envelopeId), ct);
        if (_notifyHubContext is not null)
        {
            await Task.WhenAll(
                relayTask,
                _notifyHubContext.Clients
                    .Group(group)
                    .SendAsync("EnvelopeAvailable", new NotifyWakePayload(true), ct));
        }
        else
        {
            await relayTask;
        }

        if (!_pushDispatcher.IsConfigured)
            return;

        PushRegistration? registration;
        try
        {
            registration = await _pushTokenStore.GetRegistrationAsync(recipientDeviceId, ct);
        }
        catch
        {
            // Optional wake push lookup must never impact SignalR delivery.
            return;
        }

        if (registration is not null && !string.IsNullOrWhiteSpace(registration.Token))
            FirePushWake(registration.Token, registration.Platform);
    }

    public async Task NotifyEnvelopeAvailableManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        Guid envelopeIdForPayload,
        CancellationToken ct = default)
    {
        if (recipientDeviceIds.Count == 0)
            return;

        var groups = new string[recipientDeviceIds.Count];
        for (var i = 0; i < recipientDeviceIds.Count; i++)
            groups[i] = DeviceGroup(recipientDeviceIds[i]);

        var relayTask = _hubContext.Clients
            .Groups(groups)
            .SendAsync("EnvelopeAvailable", new EnvelopeAvailablePayload(envelopeIdForPayload), ct);
        if (_notifyHubContext is not null)
        {
            await Task.WhenAll(
                relayTask,
                _notifyHubContext.Clients
                    .Groups(groups)
                    .SendAsync("EnvelopeAvailable", new NotifyWakePayload(true), ct));
        }
        else
        {
            await relayTask;
        }

        if (!_pushDispatcher.IsConfigured)
            return;

        IReadOnlyDictionary<Guid, PushRegistration> registrations;
        try
        {
            var distinctIds = recipientDeviceIds.Distinct().ToArray();
            registrations = await _pushTokenStore.GetRegistrationsAsync(distinctIds, ct);
        }
        catch
        {
            // Optional wake push lookup must never impact SignalR delivery.
            return;
        }

        foreach (var reg in registrations.Values)
        {
            if (!string.IsNullOrWhiteSpace(reg.Token))
                FirePushWake(reg.Token, reg.Platform);
        }
    }

    private void FirePushWake(string token, string platform)
    {
        // Fire-and-forget content-free wake tick; push failures must never impact SignalR delivery.
        _ = Task.Run(async () =>
        {
            try
            {
                await _pushDispatcher.SendWakeAsync(token, platform, CancellationToken.None);
            }
            catch
            {
                // Ignored: clients fall back to Direct WebSocket automatically.
            }
        });
    }

    public Task NotifyPreKeysLowAsync(
        Guid deviceId,
        int remainingCount,
        CancellationToken ct = default) =>
        _hubContext.Clients
            .Group(DeviceGroup(deviceId))
            .SendAsync("PreKeysLow", new PreKeysLowPayload(remainingCount), ct);

    public Task NotifySessionResetRequestedAsync(
        Guid targetDeviceId,
        Guid fromDeviceId,
        Guid fromUserId,
        CancellationToken ct = default) =>
        _hubContext.Clients
            .Group(DeviceGroup(targetDeviceId))
            .SendAsync(
                "SessionResetRequested",
                new SessionResetRequestedPayload(fromDeviceId, fromUserId),
                ct);

    public Task NotifyGroupMembershipChangedAsync(
        Guid recipientDeviceId,
        GroupMembershipChangedPayload payload,
        CancellationToken ct = default) =>
        _hubContext.Clients
            .Group(DeviceGroup(recipientDeviceId))
            .SendAsync("GroupMembershipChanged", payload, ct);

    public Task NotifyGroupMembershipChangedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        GroupMembershipChangedPayload payload,
        CancellationToken ct = default)
    {
        if (recipientDeviceIds.Count == 0)
            return Task.CompletedTask;

        var groups = new string[recipientDeviceIds.Count];
        for (var i = 0; i < recipientDeviceIds.Count; i++)
            groups[i] = DeviceGroup(recipientDeviceIds[i]);

        return _hubContext.Clients
            .Groups(groups)
            .SendAsync("GroupMembershipChanged", payload, ct);
    }

    public Task NotifyDeviceListChangedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        DeviceListChangedPayload payload,
        CancellationToken ct = default) =>
        SendManyAsync(recipientDeviceIds, "DeviceListChanged", payload, ct);

    public Task NotifyPendingDeviceAddedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        PendingDeviceAddedPayload payload,
        CancellationToken ct = default) =>
        SendManyAsync(recipientDeviceIds, "PendingDeviceAdded", payload, ct);

    public Task NotifyCosignRequestedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        CosignRequestedPayload payload,
        CancellationToken ct = default) =>
        SendManyAsync(recipientDeviceIds, "CosignRequested", payload, ct);

    private Task SendManyAsync(IReadOnlyList<Guid> deviceIds, string method, object payload, CancellationToken ct)
    {
        if (deviceIds.Count == 0) return Task.CompletedTask;
        var groups = deviceIds.Distinct().Select(DeviceGroup).ToArray();
        return _hubContext.Clients.Groups(groups).SendAsync(method, payload, ct);
    }

    private static string DeviceGroup(Guid deviceId) => $"device:{deviceId}";
}
