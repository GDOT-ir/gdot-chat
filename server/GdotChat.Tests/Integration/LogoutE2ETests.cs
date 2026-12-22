using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Infrastructure.Hubs;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-04 end to end: a device with a live SignalR connection logs out → the hub connection is
/// closed by the server, it cannot reconnect with the old token, refresh fails, and the other
/// device of the same account keeps its realtime connection.
/// </summary>
[Collection("Integration")]
public sealed class LogoutE2ETests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public LogoutE2ETests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private HubConnection Hub(string accessToken) =>
        new HubConnectionBuilder()
            .WithUrl(new Uri(_factory.Server.BaseAddress, "/hubs/messages"), o =>
            {
                o.Transports = HttpTransportType.LongPolling;
                o.Headers[GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName] = GdotChat.Api.Middleware.ClientVersionGateMiddleware.DefaultMinVersion;
                o.HttpMessageHandlerFactory = _ => _factory.Server.CreateHandler();
                o.AccessTokenProvider = () => Task.FromResult<string?>(accessToken);
            })
            .Build();

    /// <summary>
    /// The registry is updated in OnConnectedAsync/OnDisconnectedAsync, which run after the client
    /// sees the handshake / close, so wait for the expected count instead of reading it once.
    /// </summary>
    private static async Task WaitForCount(DeviceConnectionRegistry registry, Guid deviceId, int expected)
    {
        var until = DateTime.UtcNow.AddSeconds(10);
        while (registry.CountFor(deviceId) != expected && DateTime.UtcNow < until)
            await Task.Delay(20);
        Assert.Equal(expected, registry.CountFor(deviceId));
    }

    [Fact]
    public async Task Logout_ClosesLiveHub_BlocksReconnect_AndRefresh_OtherDeviceUnaffected()
    {
        using var anon = _factory.CreateClient();
        var phone = await anon.RegisterAsync();
        var tablet = await TestFlows.LinkSecondDeviceAsync(_factory, phone);

        await using var phoneHub = Hub(phone.AccessToken);
        await using var tabletHub = Hub(tablet.AccessToken);
        var phoneClosed = new TaskCompletionSource<Exception?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var tabletClosed = new TaskCompletionSource<Exception?>(TaskCreationOptions.RunContinuationsAsynchronously);
        phoneHub.Closed += e => { phoneClosed.TrySetResult(e); return Task.CompletedTask; };
        tabletHub.Closed += e => { tabletClosed.TrySetResult(e); return Task.CompletedTask; };
        await phoneHub.StartAsync();
        await tabletHub.StartAsync();

        var registry = _factory.Services.GetRequiredService<DeviceConnectionRegistry>();
        await WaitForCount(registry, phone.DeviceId, 1);
        await WaitForCount(registry, tablet.DeviceId, 1);

        using var phoneRest = TestFlows.ClientFor(_factory, phone);
        Assert.Equal(HttpStatusCode.NoContent, (await phoneRest.PostAsync("/v1/auth/logout", null)).StatusCode);

        var closed = await Task.WhenAny(phoneClosed.Task, Task.Delay(TimeSpan.FromSeconds(15)));
        Assert.Same(phoneClosed.Task, closed);
        Assert.Equal(HubConnectionState.Disconnected, phoneHub.State);
        await WaitForCount(registry, phone.DeviceId, 0);

        // Reconnecting with the still-unexpired access token is refused.
        await using var retry = Hub(phone.AccessToken);
        var reconnect = await Record.ExceptionAsync(() => retry.StartAsync());
        Assert.NotNull(reconnect);
        Assert.Contains("401", reconnect.ToString());

        var refresh = await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(phone.RefreshToken));
        Assert.Equal(HttpStatusCode.Unauthorized, refresh.StatusCode);

        // The other device's live connection is untouched.
        Assert.False(tabletClosed.Task.IsCompleted);
        Assert.Equal(HubConnectionState.Connected, tabletHub.State);
        Assert.Equal(1, registry.CountFor(tablet.DeviceId));
    }
}
