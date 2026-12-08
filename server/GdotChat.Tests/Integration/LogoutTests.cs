using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>SEC-04 API tests for POST /v1/auth/logout. Every test registers its own users.</summary>
[Collection("Integration")]
public sealed class LogoutTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public LogoutTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private async Task<HttpResponseMessage> RefreshAsync(string refreshToken)
    {
        using var anon = _factory.CreateClient();
        return await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(refreshToken));
    }

    [Fact]
    public async Task Logout_RequiresAuthentication()
    {
        using var anon = _factory.CreateClient();
        var r = await anon.PostAsync("/v1/auth/logout", null);
        Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
    }

    [Fact]
    public async Task Logout_RevokesRefreshFamily_AndKillsAccessToken()
    {
        using var anon = _factory.CreateClient();
        var original = await anon.RegisterAsync();

        // Rotate once so the device has an older (rotated) and a current token in its family.
        var rotatedResponse = await RefreshAsync(original.RefreshToken);
        rotatedResponse.EnsureSuccessStatusCode();
        var current = (await rotatedResponse.Content.ReadFromJsonAsync<AuthResultDto>())!;

        using var client = TestFlows.ClientFor(_factory, current);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/devices/me")).StatusCode);

        var logout = await client.PostAsync("/v1/auth/logout", null);
        Assert.Equal(HttpStatusCode.NoContent, logout.StatusCode);

        Assert.Equal(HttpStatusCode.Unauthorized, (await RefreshAsync(current.RefreshToken)).StatusCode);
        // The rotated predecessor is outside the 5 s grace window only later, but it must not mint tokens either.
        Assert.False((await RefreshAsync(original.RefreshToken)).IsSuccessStatusCode);
        // The still-unexpired access token is dead immediately.
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/v1/devices/me")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsync("/v1/auth/logout", null)).StatusCode);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        var tokens = await db.Set<RefreshToken>().AsNoTracking()
            .Where(t => t.DeviceId == current.DeviceId).ToListAsync();
        Assert.NotEmpty(tokens);
        Assert.All(tokens, t =>
        {
            Assert.NotNull(t.RevokedAt);
            Assert.Null(t.SuccessorCiphertext);
        });
        var device = await db.Set<Device>().AsNoTracking().FirstAsync(d => d.Id == current.DeviceId);
        Assert.Equal(GdotChat.Domain.Enums.DeviceState.LoggedOut, device.State);
    }

    [Fact]
    public async Task Logout_OnlyAffectsTheCallingDevice()
    {
        using var anon = _factory.CreateClient();
        var phone = await anon.RegisterAsync();
        var tablet = await TestFlows.LinkSecondDeviceAsync(_factory, phone);
        var peer = await anon.RegisterAsync();

        using var phoneClient = TestFlows.ClientFor(_factory, phone);
        Assert.Equal(HttpStatusCode.NoContent, (await phoneClient.PostAsync("/v1/auth/logout", null)).StatusCode);

        using var tabletClient = TestFlows.ClientFor(_factory, tablet);
        Assert.Equal(HttpStatusCode.OK, (await tabletClient.GetAsync("/v1/devices/me")).StatusCode);
        Assert.True((await RefreshAsync(tablet.RefreshToken)).IsSuccessStatusCode);

        // Contacts no longer see (or encrypt to) the logged-out device.
        using var peerClient = TestFlows.ClientFor(_factory, peer);
        Assert.Equal(HttpStatusCode.NotFound, (await peerClient.GetAsync($"/v1/users/{phone.UserId}/devices/{phone.DeviceId}/prekey-bundle")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await peerClient.GetAsync($"/v1/users/{tablet.UserId}/devices/{tablet.DeviceId}/prekey-bundle")).StatusCode);
        var toDead = await TestFlows.SendOpaqueAsync(peerClient, phone);
        Assert.False(toDead.IsSuccessStatusCode);
        Assert.True((await TestFlows.SendOpaqueAsync(peerClient, tablet)).IsSuccessStatusCode);
    }

    [Fact]
    public async Task Logout_DropsUndeliveredEnvelopesForTheDevice()
    {
        using var anon = _factory.CreateClient();
        var me = await anon.RegisterAsync();
        var peer = await anon.RegisterAsync();
        using var peerClient = TestFlows.ClientFor(_factory, peer);
        (await TestFlows.SendOpaqueAsync(peerClient, me, "one")).EnsureSuccessStatusCode();
        (await TestFlows.SendOpaqueAsync(peerClient, me, "two")).EnsureSuccessStatusCode();

        using var client = TestFlows.ClientFor(_factory, me);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsync("/v1/auth/logout", null)).StatusCode);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        Assert.Equal(0, await db.Set<MessageEnvelope>().CountAsync(e => e.RecipientDeviceId == me.DeviceId));
    }

    [Fact]
    public async Task AfterLogout_SameAccount_CanSignInAgainAsANewDevice()
    {
        using var anon = _factory.CreateClient();
        var username = TestData.UniqueUsername();
        var first = await anon.RegisterAsync(TestData.CreateRegisterRequest(username, oneTimePreKeyCount: 5));
        using (var c = TestFlows.ClientFor(_factory, first))
            Assert.Equal(HttpStatusCode.NoContent, (await c.PostAsync("/v1/auth/logout", null)).StatusCode);

        // The old device can never log in again (challenge login refuses a logged-out device)…
        var (acct, oldPhone) = HttpClientExtensions.KitFor(first.DeviceId);
        var ch = await GdotChat.Tests.Identity.ChallengeKit.ChallengeAsync(anon, first.DeviceId);
        var oldLogin = await GdotChat.Tests.Identity.ChallengeKit.VerifyAsync(anon, GdotChat.Tests.Identity.ChallengeKit.Signed(ch, first.DeviceId, oldPhone, oldPhone));
        Assert.Equal(HttpStatusCode.Unauthorized, oldLogin.StatusCode);

        // …a fresh install of the same account joins as a new device (MIK-signed add after recovery-code entry).
        var second = await TestFlows.LinkSecondDeviceAsync(_factory, first);
        Assert.Equal(first.UserId, second.UserId);
        Assert.NotEqual(first.DeviceId, second.DeviceId);
    }
}
