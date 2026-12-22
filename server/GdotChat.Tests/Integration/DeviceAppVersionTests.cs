using System.Net;
using System.Net.Http.Json;
using GdotChat.Api.Middleware;
using GdotChat.Application.DTOs;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>P2-07: the 0.4.0 Client:MinVersion floor and the X-Gdot-Client value parsing.</summary>
public sealed class ClientMinVersionFloorTests
{
    private static IConfiguration Config(string? min) =>
        new ConfigurationBuilder()
            .AddInMemoryCollection(min is null ? [] : [new KeyValuePair<string, string?>("Client:MinVersion", min)])
            .Build();

    [Theory]
    [InlineData("0.3.9")]
    [InlineData("0.3.0")]
    [InlineData("0.1.0")]
    [InlineData("0.0.1")]
    [InlineData("0.4")] // == 0.4.0, allowed — see the passing theory
    public void BelowFloor_Throws_Unless_Equal(string min)
    {
        if (min == "0.4")
        {
            Assert.Equal(new Version(0, 4, 0), ClientVersionGateMiddleware.ResolveMinVersion(Config(min)).Min);
            return;
        }
        var ex = Assert.Throws<InvalidOperationException>(() => ClientVersionGateMiddleware.ResolveMinVersion(Config(min)));
        Assert.Contains("below the protocol floor", ex.Message);
        Assert.Throws<InvalidOperationException>(() => new ClientVersionGateMiddleware(_ => Task.CompletedTask, Config(min)));
    }

    [Theory]
    [InlineData("not-a-version")]
    [InlineData("v0.5.0")]
    [InlineData("abc.def")]
    [InlineData("1")]
    public void Malformed_Throws(string min)
    {
        var ex = Assert.Throws<InvalidOperationException>(() => ClientVersionGateMiddleware.ResolveMinVersion(Config(min)));
        Assert.Contains("is not a version", ex.Message);
    }

    [Theory]
    [InlineData(null, "0.4.0")]
    [InlineData("", "0.4.0")]
    [InlineData("0.4.0", "0.4.0")]
    [InlineData("0.4.1", "0.4.1")]
    [InlineData("0.5.0", "0.5.0")]
    [InlineData("1.0.0-rc.1", "1.0.0-rc.1")]
    public void AtOrAboveFloor_Succeeds(string? min, string expectedText)
    {
        var (_, text) = ClientVersionGateMiddleware.ResolveMinVersion(Config(min));
        Assert.Equal(expectedText, text);
        _ = new ClientVersionGateMiddleware(_ => Task.CompletedTask, Config(min));
    }

    [Theory]
    [InlineData("0.4.0", "0.4.0")]
    [InlineData(" 0.5.2 ", "0.5.2")]
    [InlineData("0.5", "0.5.0")]
    [InlineData("0.5.0-beta.1", "0.5.0")]
    [InlineData("0.5.0+42", "0.5.0")]
    [InlineData(null, null)]
    [InlineData("", null)]
    [InlineData("garbage", null)]
    [InlineData("0.5.0-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", null)] // > 32 chars
    public void RecordableVersion_Normalises_And_Rejects(string? header, string? expected) =>
        Assert.Equal(expected, ClientVersionGateMiddleware.RecordableVersion(header));
}

/// <summary>
/// P2-07: each device's app version (X-Gdot-Client) is recorded on authenticated requests, shown on the
/// owner's GET /v1/devices/me, and never exposed to other users.
/// </summary>
[Collection("Integration")]
public sealed class DeviceAppVersionTests
{
    private readonly WebApplicationFactory<Program> _factory;

    public DeviceAppVersionTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory.IdentityHost;
    }

    private HttpClient ClientWithVersion(AuthResultDto auth, string version)
    {
        var c = ChallengeKit.Authed(_factory, auth);
        c.DefaultRequestHeaders.Remove(ClientVersionGateMiddleware.HeaderName);
        c.DefaultRequestHeaders.Add(ClientVersionGateMiddleware.HeaderName, version);
        return c;
    }

    private async Task<string?> DbVersionAsync(Guid deviceId)
    {
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        return await db.Devices.AsNoTracking().Where(d => d.Id == deviceId).Select(d => d.AppVersion).SingleAsync();
    }

    private async Task<string?> OwnListedVersionAsync(HttpClient c, Guid deviceId)
    {
        var me = await c.GetFromJsonAsync<List<OwnDeviceSummaryDto>>("/v1/devices/me");
        return Assert.Single(me!, d => d.DeviceId == deviceId).AppVersion;
    }

    [Fact]
    public async Task AuthenticatedRequests_Record_And_Update_AppVersion_OnOwnList()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var auth = await ChallengeKit.LoginAsync(_factory, phone);

        using (var c = ClientWithVersion(auth, "0.4.0"))
            Assert.Equal("0.4.0", await OwnListedVersionAsync(c, phone.Id));
        Assert.Equal("0.4.0", await DbVersionAsync(phone.Id));

        using (var c = ClientWithVersion(auth, "0.5.2-beta.1"))
            Assert.Equal("0.5.2", await OwnListedVersionAsync(c, phone.Id));
        Assert.Equal("0.5.2", await DbVersionAsync(phone.Id));

        // Oversized: passes the gate (still a version) but is not recorded.
        using (var c = ClientWithVersion(auth, "0.6.0-" + new string('x', 40)))
            Assert.Equal("0.5.2", await OwnListedVersionAsync(c, phone.Id));
        Assert.Equal("0.5.2", await DbVersionAsync(phone.Id));
    }

    [Fact]
    public async Task InvalidHeader_IsRejected_ByTheGate_AndNeverRecorded()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var auth = await ChallengeKit.LoginAsync(_factory, phone);
        using (var c = ClientWithVersion(auth, "0.4.1")) await OwnListedVersionAsync(c, phone.Id);

        using var bad = ClientWithVersion(auth, "not-a-version");
        Assert.Equal(HttpStatusCode.UpgradeRequired, (await bad.GetAsync("/v1/devices/me")).StatusCode);
        using var old = ClientWithVersion(auth, "0.3.0");
        Assert.Equal(HttpStatusCode.UpgradeRequired, (await old.GetAsync("/v1/devices/me")).StatusCode);
        Assert.Equal("0.4.1", await DbVersionAsync(phone.Id));
    }

    [Fact]
    public async Task SameVersion_DoesNotRewrite_TheRow()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var auth = await ChallengeKit.LoginAsync(_factory, phone);
        using var c = ClientWithVersion(auth, "0.4.3");
        await OwnListedVersionAsync(c, phone.Id);

        // Postgres bumps a row's xmin on every UPDATE: the same header again must not write.
        var before = await XminAsync(phone.Id);
        await OwnListedVersionAsync(c, phone.Id);
        await OwnListedVersionAsync(c, phone.Id);
        Assert.Equal(before, await XminAsync(phone.Id));

        using var newer = ClientWithVersion(auth, "0.4.4");
        await OwnListedVersionAsync(newer, phone.Id);
        Assert.NotEqual(before, await XminAsync(phone.Id));
        Assert.Equal("0.4.4", await DbVersionAsync(phone.Id));
    }

    private async Task<string> XminAsync(Guid deviceId)
    {
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        return await db.Database
            .SqlQuery<string>($"SELECT xmin::text AS \"Value\" FROM devices WHERE \"Id\" = {deviceId}")
            .SingleAsync();
    }

    [Fact]
    public async Task AppVersion_IsNeverExposed_ToOtherUsers()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _a = acct;
        var auth = await ChallengeKit.LoginAsync(_factory, phone);
        using (var c = ClientWithVersion(auth, "0.4.7")) Assert.Equal("0.4.7", await OwnListedVersionAsync(c, phone.Id));

        var (carolAcct, carolPhone) = await IdentityApi.RegisterAsync(_factory);
        using var _c = carolAcct;
        var carol = await ChallengeKit.LoginAsync(_factory, carolPhone);
        using var carolClient = ChallengeKit.Authed(_factory, carol);

        foreach (var path in new[]
                 {
                     $"/v1/users/{acct.AccountId}",
                     $"/v1/users/{acct.AccountId}/sealed-capabilities",
                     $"/v1/users/{acct.AccountId}/devices/{phone.Id}/prekey-bundle",
                     $"/v1/accounts/{acct.AccountId}/device-lists",
                 })
        {
            var r = await carolClient.GetAsync(path);
            var body = await r.Content.ReadAsStringAsync();
            Assert.DoesNotContain("appVersion", body, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("0.4.7", body);
        }
    }
}
