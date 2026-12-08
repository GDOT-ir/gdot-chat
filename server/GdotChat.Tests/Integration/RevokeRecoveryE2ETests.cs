using System.Net;
using System.Net.Http.Json;
using GdotChat.Api.Middleware;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Tests.Identity;

namespace GdotChat.Tests.Integration;

/// <summary>
/// E2E (steps 10–11): Alice links a tablet, loses it (MIK revoke from the recovery code), then loses
/// her phone too and recovers the account on a new phone. Bob keeps messaging throughout; every
/// removed device stops receiving at once, and an outdated app is told to update (426).
/// </summary>
[Collection("Integration")]
public sealed class RevokeRecoveryE2ETests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public RevokeRecoveryE2ETests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private async Task<int> PendingCountAsync(AuthResultDto auth)
    {
        using var c = TestFlows.ClientFor(_factory, auth);
        var r = await c.GetAsync("/v1/messages/pending?limit=50");
        if (r.StatusCode == HttpStatusCode.Unauthorized) return -1;
        return (await r.Content.ReadFromJsonAsync<List<MessageEnvelopeDto>>())!.Count;
    }

    [Fact]
    public async Task LoseTablet_ThenLosePhone_RecoverOnNewPhone_BobKeepsTalkingToTheRightDevices()
    {
        using var anon = _factory.CreateClient();
        var phoneAuth = await anon.RegisterAsync();
        var tabletAuth = await TestFlows.LinkSecondDeviceAsync(_factory, phoneAuth);
        var (acct, _) = HttpClientExtensions.KitFor(phoneAuth.DeviceId);
        var bob = await anon.RegisterAsync();
        using var bobClient = TestFlows.ClientFor(_factory, bob);

        // Bob → both of Alice's devices.
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bobClient, phoneAuth)).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bobClient, tabletAuth)).StatusCode);
        Assert.Equal(1, await PendingCountAsync(tabletAuth));

        // The tablet is stolen: Alice types her recovery code on the phone → MIK-signed revoke.
        var v = acct.Current!.List.Version + 1;
        var revoke = acct.SignMik(acct.Body(v, acct.Carried(tabletAuth.DeviceId), [new RemovedDevice(tabletAuth.DeviceId, RemovalReason.REVOKE)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, revoke)).StatusCode);
        Assert.Equal(-1, await PendingCountAsync(tabletAuth)); // the thief's session is dead immediately
        Assert.NotEqual(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bobClient, tabletAuth)).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bobClient, phoneAuth)).StatusCode);
        Assert.Equal(2, await PendingCountAsync(phoneAuth));

        // The phone is lost too. A new phone with only the 24 words recovers the account.
        var found = (await anon.GetFromJsonAsync<RecoveryLookupDto>(
            $"/v1/accounts/recovery?mik={Uri.EscapeDataString(Convert.ToBase64String(acct.MikPublic))}"))!;
        Assert.Equal(phoneAuth.UserId, found.UserId);
        var current = DeviceListCodec.DecodeSigned(Convert.FromBase64String(found.SignedDeviceListBase64));
        var newPhone = acct.NewPhone();
        acct.RotateUsk(KitAccount.NewEdKey());
        var rv = found.Version + 1;
        var recovery = acct.SignMik(acct.Body(
            rv,
            [acct.Entry(newPhone, acct.MikCert(newPhone), rv)],
            current.List.Devices.Select(d => new RemovedDevice(d.DeviceId, RemovalReason.REVOKE)).ToList()));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, recovery, newPhone.Bundle(otks: 5))).StatusCode);
        var newAuth = await ChallengeKit.LoginAsync(_factory, newPhone);
        Assert.Equal(phoneAuth.UserId, newAuth.UserId);

        // Old phone: dead, mailbox gone. New phone: reachable.
        Assert.Equal(-1, await PendingCountAsync(phoneAuth));
        Assert.NotEqual(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bobClient, phoneAuth)).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bobClient, newAuth)).StatusCode);
        Assert.Equal(1, await PendingCountAsync(newAuth));

        // Bob's view of Alice: a fresh list with only the new phone.
        var lists = (await bobClient.GetFromJsonAsync<List<StoredDeviceListDto>>($"/v1/accounts/{phoneAuth.UserId}/device-lists?fromVersion={rv}"))!;
        var latest = DeviceListCodec.DecodeSigned(Convert.FromBase64String(lists.Single().SignedDeviceListBase64));
        Assert.Equal([newPhone.Id], latest.List.Devices.Select(d => d.DeviceId));

        // An outdated app (0.1.x sends no version header) is told to update, even with a valid token.
        using var oldApp = TestFlows.ClientFor(_factory, newAuth);
        oldApp.DefaultRequestHeaders.Remove(ClientVersionGateMiddleware.HeaderName);
        Assert.Equal(HttpStatusCode.UpgradeRequired, (await oldApp.GetAsync("/v1/messages/pending?limit=1")).StatusCode);
    }
}
