using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Security;
using GdotChat.Infrastructure.Hubs;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// N4-09 Option 3: split-scope auth token tests.
/// Verifies fail-closed enforcement across REST + SignalR hubs, notify-only wake delivery
/// without message metadata, inability to escalate notify -> full, and immediate revocation
/// of both full and notify tokens on logout.
/// </summary>
[Collection("Integration")]
public sealed class SplitScopeTokenTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public SplitScopeTokenTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private HubConnection BuildHub(string path, string token) =>
        new HubConnectionBuilder()
            .WithUrl(new Uri(_factory.Server.BaseAddress, path), o =>
            {
                o.Transports = HttpTransportType.LongPolling;
                o.Headers[GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName] = GdotChat.Api.Middleware.ClientVersionGateMiddleware.DefaultMinVersion;
                o.HttpMessageHandlerFactory = _ => _factory.Server.CreateHandler();
                o.AccessTokenProvider = () => Task.FromResult<string?>(token);
            })
            .Build();

    private static async Task WaitForCount(DeviceConnectionRegistry registry, Guid deviceId, int expected)
    {
        var until = DateTime.UtcNow.AddSeconds(10);
        while (registry.CountFor(deviceId) != expected && DateTime.UtcNow < until)
            await Task.Delay(20);
        Assert.Equal(expected, registry.CountFor(deviceId));
    }

    [Fact]
    public async Task LoginAndRefresh_IssueDisjointFullAndNotifyTokens()
    {
        using var anon = _factory.CreateClient();
        var auth = await anon.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));

        Assert.False(string.IsNullOrWhiteSpace(auth.NotifyToken));
        Assert.NotNull(auth.NotifyTokenExpiresAt);
        Assert.True(auth.NotifyTokenExpiresAt > DateTimeOffset.UtcNow.AddDays(1));

        var handler = new JwtSecurityTokenHandler();
        var fullJwt = handler.ReadJwtToken(auth.AccessToken);
        var notifyJwt = handler.ReadJwtToken(auth.NotifyToken);

        var fullScopes = AuthScopes.Parse(fullJwt.Claims.First(c => c.Type == AuthScopes.ClaimType).Value);
        var notifyScopes = AuthScopes.Parse(notifyJwt.Claims.First(c => c.Type == AuthScopes.ClaimType).Value);

        Assert.DoesNotContain(AuthScopes.Notify, fullScopes);
        Assert.Equal([AuthScopes.Notify], notifyScopes);

        // Refresh also issues a fresh notify token.
        var refreshRes = await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth.RefreshToken));
        refreshRes.EnsureSuccessStatusCode();
        var refreshed = (await refreshRes.Content.ReadFromJsonAsync<AuthResultDto>())!;
        Assert.False(string.IsNullOrWhiteSpace(refreshed.NotifyToken));
        var refreshedNotifyScopes = AuthScopes.Parse(
            handler.ReadJwtToken(refreshed.NotifyToken).Claims.First(c => c.Type == AuthScopes.ClaimType).Value);
        Assert.Equal([AuthScopes.Notify], refreshedNotifyScopes);
    }

    [Fact]
    public async Task NotifyToken_IsRejectedWith403_OnAllNormalEndpointsAndDefaultPolicy()
    {
        using var anon = _factory.CreateClient();
        var me = await anon.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));
        var peer = await anon.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));
        Assert.False(string.IsNullOrWhiteSpace(me.NotifyToken));

        using var notifyClient = _factory.CreateClient();
        notifyClient.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", me.NotifyToken);

        // Messages
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.GetAsync("/v1/messages/pending")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.PostAsJsonAsync("/v1/messages",
            new SendMessageRequest(peer.UserId, peer.DeviceId, 3, TestData.B64(64)))).StatusCode);

        // Users & Devices & Push & Groups & Session & Prekeys
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.GetAsync("/v1/users/search?query=a")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.GetAsync("/v1/devices/me")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "fake" })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.GetAsync("/v1/groups")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.PostAsJsonAsync("/v1/session-resets",
            new SessionResetRequest(peer.DeviceId))).StatusCode);

        // Bare [Authorize] fail-closed DefaultPolicy (logout) and notify-token mint endpoint
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.PostAsync("/v1/auth/logout", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await notifyClient.PostAsync("/v1/auth/notify-token", null)).StatusCode);

        // Cannot pass notify token as a refresh token to escalate to full scope
        var escalate = await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(me.NotifyToken!));
        Assert.Equal(HttpStatusCode.Unauthorized, escalate.StatusCode);
    }

    [Fact]
    public async Task FullToken_CanMintNotifyToken_ViaDedicatedEndpoint()
    {
        using var anon = _factory.CreateClient();
        var me = await anon.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));

        using var fullClient = TestFlows.ClientFor(_factory, me);
        var res = await fullClient.PostAsync("/v1/auth/notify-token", null);
        res.EnsureSuccessStatusCode();
        var dto = (await res.Content.ReadFromJsonAsync<NotifyTokenDto>())!;
        Assert.False(string.IsNullOrWhiteSpace(dto.NotifyToken));
        Assert.True(dto.ExpiresAt > DateTimeOffset.UtcNow.AddDays(1));

        var jwt = new JwtSecurityTokenHandler().ReadJwtToken(dto.NotifyToken);
        Assert.Equal([AuthScopes.Notify], AuthScopes.Parse(jwt.Claims.First(c => c.Type == AuthScopes.ClaimType).Value));
    }

    [Fact]
    public async Task HubsEnforceStrictScopeSeparation()
    {
        using var anon = _factory.CreateClient();
        var me = await anon.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));

        // Notify token is rejected on foreground /hubs/messages (403)
        await using var notifyOnMessages = BuildHub("/hubs/messages", me.NotifyToken!);
        var err1 = await Record.ExceptionAsync(() => notifyOnMessages.StartAsync());
        Assert.NotNull(err1);
        Assert.Contains("403", err1.ToString());

        // Full access token is rejected on /hubs/notify (403)
        await using var fullOnNotify = BuildHub("/hubs/notify", me.AccessToken);
        var err2 = await Record.ExceptionAsync(() => fullOnNotify.StartAsync());
        Assert.NotNull(err2);
        Assert.Contains("403", err2.ToString());
    }

    [Fact]
    public async Task NotifyHub_ReceivesContentFreeWakePing_AndDiesImmediatelyOnLogout()
    {
        using var anon = _factory.CreateClient();
        var recipient = await anon.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));
        var sender = await anon.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));

        await using var notifyHub = BuildHub("/hubs/notify", recipient.NotifyToken!);
        var wakeReceived = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        var hubClosed = new TaskCompletionSource<Exception?>(TaskCreationOptions.RunContinuationsAsynchronously);
        notifyHub.On<JsonElement>("EnvelopeAvailable", payload => wakeReceived.TrySetResult(payload));
        notifyHub.Closed += e => { hubClosed.TrySetResult(e); return Task.CompletedTask; };

        await notifyHub.StartAsync();
        var registry = _factory.Services.GetRequiredService<DeviceConnectionRegistry>();
        await WaitForCount(registry, recipient.DeviceId, 1);

        // Sender sends an encrypted envelope -> recipient's /hubs/notify receives content-free wake.
        using var senderClient = TestFlows.ClientFor(_factory, sender);
        (await TestFlows.SendOpaqueAsync(senderClient, recipient, "hello")).EnsureSuccessStatusCode();

        var winner = await Task.WhenAny(wakeReceived.Task, Task.Delay(TimeSpan.FromSeconds(10)));
        Assert.Same(wakeReceived.Task, winner);
        var wakeJson = await wakeReceived.Task;
        Assert.True(wakeJson.TryGetProperty("wake", out var wakeProp) && wakeProp.GetBoolean());
        // Must not leak envelopeId, senderId, groupId, or ciphertext on the notify hub.
        Assert.False(wakeJson.TryGetProperty("envelopeId", out _));
        Assert.False(wakeJson.TryGetProperty("senderId", out _));
        Assert.False(wakeJson.TryGetProperty("ciphertext", out _));

        // Logout with full token immediately aborts /hubs/notify and invalidates the notify token.
        using var recipientFull = TestFlows.ClientFor(_factory, recipient);
        Assert.Equal(HttpStatusCode.NoContent, (await recipientFull.PostAsync("/v1/auth/logout", null)).StatusCode);

        var closedWinner = await Task.WhenAny(hubClosed.Task, Task.Delay(TimeSpan.FromSeconds(15)));
        Assert.Same(hubClosed.Task, closedWinner);
        await WaitForCount(registry, recipient.DeviceId, 0);

        // Reconnecting to /hubs/notify with the old notify token fails immediately (401).
        await using var retryNotify = BuildHub("/hubs/notify", recipient.NotifyToken!);
        var retryErr = await Record.ExceptionAsync(() => retryNotify.StartAsync());
        Assert.NotNull(retryErr);
        Assert.Contains("401", retryErr.ToString());
    }
}
