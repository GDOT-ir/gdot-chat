using Microsoft.AspNetCore.Mvc.Testing;
using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Tests.Identity;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Phase 1 step 9 / SEC-11: the unsigned per-user device listing (GET v1/users/{id}/devices) is
/// removed; clients read the signed chain from GET v1/accounts/{id}/device-lists, paged with
/// fromVersion + limit (clamped to 1..100). Every test registers its own MIK accounts.
/// </summary>
[Collection("Integration")]
public sealed class VerifiedDeviceDirectoryTests
{
    private readonly WebApplicationFactory<Program> _factory;

    public VerifiedDeviceDirectoryTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory.IdentityHost;
    }

    private static async Task<List<long>> VersionsAsync(HttpClient c, Guid userId, string query)
    {
        var r = await c.GetAsync($"/v1/accounts/{userId}/device-lists{query}");
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        return (await r.Content.ReadFromJsonAsync<List<StoredDeviceListDto>>())!.Select(l => l.Version).ToList();
    }

    [Fact]
    public async Task UsersDevicesEndpoint_IsGone_ForContactsAndForSelf_PrekeyBundleStays()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var (otherAcct, otherPhone) = await IdentityApi.RegisterAsync(_factory);
        using var __ = otherAcct;
        var me = await ChallengeKit.LoginAsync(_factory, phone);
        var other = await ChallengeKit.LoginAsync(_factory, otherPhone);
        using var meClient = TestFlows.ClientFor(_factory, me);
        using var otherClient = TestFlows.ClientFor(_factory, other);

        Assert.Equal(HttpStatusCode.NotFound, (await otherClient.GetAsync($"/v1/users/{acct.AccountId}/devices")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await meClient.GetAsync($"/v1/users/{acct.AccountId}/devices")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await otherClient.GetAsync($"/v1/users/{Guid.NewGuid()}/devices")).StatusCode);
        // What replaced it (signed chain) and what stays (bundle of a device from that chain).
        Assert.Equal([1L], await VersionsAsync(otherClient, acct.AccountId, ""));
        Assert.Equal(HttpStatusCode.OK, (await otherClient.GetAsync($"/v1/users/{acct.AccountId}/devices/{phone.Id}/prekey-bundle")).StatusCode);
        // Own device listing is unaffected.
        Assert.Equal(HttpStatusCode.OK, (await meClient.GetAsync("/v1/devices/me")).StatusCode);
    }

    [Fact]
    public async Task DeviceLists_PageWith_FromVersion_AndClampedLimit()
    {
        var (acct, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = acct;
        for (var v = 2; v <= 5; v++)
            Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, acct.SignMik(acct.Body(v, acct.Carried())))).StatusCode);
        using var c = await IdentityApi.AuthedClientAsync(_factory);

        Assert.Equal([1L, 2L, 3L, 4L, 5L], await VersionsAsync(c, acct.AccountId, ""));
        Assert.Equal([1L, 2L], await VersionsAsync(c, acct.AccountId, "?limit=2"));
        Assert.Equal([3L, 4L], await VersionsAsync(c, acct.AccountId, "?fromVersion=3&limit=2"));
        Assert.Equal([5L], await VersionsAsync(c, acct.AccountId, "?fromVersion=5"));
        Assert.Empty(await VersionsAsync(c, acct.AccountId, "?fromVersion=6"));
        Assert.Equal([1L], await VersionsAsync(c, acct.AccountId, "?limit=0"));
        Assert.Equal([1L, 2L, 3L, 4L, 5L], await VersionsAsync(c, acct.AccountId, "?limit=1000"));
        Assert.Empty(await VersionsAsync(c, Guid.NewGuid(), ""));

        // Pages chain: each page's first list links to the previous page's last one.
        var p1 = (await c.GetFromJsonAsync<List<StoredDeviceListDto>>($"/v1/accounts/{acct.AccountId}/device-lists?limit=2"))!;
        var p2 = (await c.GetFromJsonAsync<List<StoredDeviceListDto>>($"/v1/accounts/{acct.AccountId}/device-lists?fromVersion=3&limit=2"))!;
        var last = DeviceListCodec.DecodeSigned(Convert.FromBase64String(p1[^1].SignedDeviceListBase64));
        var first = DeviceListCodec.DecodeSigned(Convert.FromBase64String(p2[0].SignedDeviceListBase64));
        Assert.True(DeviceListValidator.Validate(last, first).Ok);
    }
}
