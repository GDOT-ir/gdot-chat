using Microsoft.AspNetCore.Mvc.Testing;
using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Hosting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Phase 1 step 6 (SEC-08 / SEC-14): challenge-response login with XEdDSA (identity key) + P-256
/// (DSK), legacy password/link endpoints removed behind the identity flag, refresh refused for
/// inactive devices, 10-minute access tokens, and pending devices receiving nothing (decision
/// 2026-12-06 (1)). Every test registers its own MIK accounts / legacy users.
/// </summary>
[Collection("Integration")]
public sealed class ChallengeAuthTests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    /// <summary>Identity flag ON (MIK accounts, challenge login, no passwords).</summary>
    private readonly WebApplicationFactory<Program> _factory;

    public ChallengeAuthTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory.IdentityHost;
    }

    private async Task MutateDeviceAsync(Guid deviceId, Action<Device> change)
    {
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        var d = await db.Devices.AsTracking().SingleAsync(x => x.Id == deviceId);
        change(d);
        await db.SaveChangesAsync();
    }

    [Fact]
    public async Task HappyPath_BothSignatures_IssueTokens_ThatWork()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        using var c = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(c, phone.Id);
        Assert.Equal("gdot-chat", ch.Origin);
        Assert.Equal(32, Convert.FromBase64String(ch.NonceBase64).Length);
        Assert.InRange(ch.ExpiresAtMs - ch.IssuedAtMs, 10_000, 600_000);

        var r = await ChallengeKit.VerifyAsync(c, ChallengeKit.Signed(ch, phone.Id, phone, phone));
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        var auth = (await r.Content.ReadFromJsonAsync<AuthResultDto>())!;
        Assert.Equal(acct.AccountId, auth.UserId);
        Assert.Equal(phone.Id, auth.DeviceId);

        using var authed = ChallengeKit.Authed(_factory, auth);
        var me = await authed.GetFromJsonAsync<List<DeviceSummaryDto>>("/v1/devices/me");
        Assert.Contains(me!, d => d.DeviceId == phone.Id);
        // Refresh rotates as before.
        var refreshed = await c.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth.RefreshToken));
        Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
    }

    [Fact]
    public async Task AccessTokens_LiveTenMinutes()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var auth = await ChallengeKit.LoginAsync(_factory, phone);
        var jwt = new JwtSecurityTokenHandler().ReadJwtToken(auth.AccessToken);
        Assert.InRange((jwt.ValidTo - DateTime.UtcNow).TotalMinutes, 9, 10.1);
        Assert.InRange((auth.AccessTokenExpiresAt - DateTimeOffset.UtcNow).TotalMinutes, 9, 10.1);
    }

    [Fact]
    public async Task Challenge_IsSingleUse_EvenAfterAFailedAttempt()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        using var c = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(c, phone.Id);
        var good = ChallengeKit.Signed(ch, phone.Id, phone, phone);
        Assert.Equal(HttpStatusCode.OK, (await ChallengeKit.VerifyAsync(c, good)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await ChallengeKit.VerifyAsync(c, good)).StatusCode);

        // A failed attempt burns the challenge too (no grinding on one nonce).
        var ch2 = await ChallengeKit.ChallengeAsync(c, phone.Id);
        // negative-sig-test: zeroed DSK signature must be rejected with 401 and burn challenge
        var bad = ChallengeKit.Signed(ch2, phone.Id, phone, phone) with { DskSignatureBase64 = Convert.ToBase64String(new byte[64]) };
        Assert.Equal(HttpStatusCode.Unauthorized, (await ChallengeKit.VerifyAsync(c, bad)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await ChallengeKit.VerifyAsync(c, ChallengeKit.Signed(ch2, phone.Id, phone, phone))).StatusCode);
    }

    [Fact]
    public async Task ExpiredChallenge_IsRejected()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        using var c = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(c, phone.Id);
        using (var scope = _factory.Services.CreateScope())
        {
            var db = IdentityApi.Db(scope);
            var row = await db.Set<AuthChallenge>().AsTracking().SingleAsync(x => x.Id == ch.ChallengeId);
            row.ExpiresAt = DateTimeOffset.UtcNow.AddSeconds(-1);
            await db.SaveChangesAsync();
        }
        Assert.Equal(HttpStatusCode.Unauthorized, (await ChallengeKit.VerifyAsync(c, ChallengeKit.Signed(ch, phone.Id, phone, phone))).StatusCode);
    }

    [Fact]
    public async Task EveryWrongSignatureOrBinding_Fails_WithTheSameError()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var (other, otherPhone) = await IdentityApi.RegisterAsync(_factory);
        using var __ = other;
        using var c = _factory.CreateClient();

        async Task<string> Attempt(Func<LoginChallengeDto, VerifyChallengeRequest> build, Guid challengeFor)
        {
            var ch = await ChallengeKit.ChallengeAsync(c, challengeFor);
            var r = await ChallengeKit.VerifyAsync(c, build(ch));
            Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
            return await IdentityApi.ErrorAsync(r);
        }

        var errors = new List<string>
        {
            // Identity signature by another device's key (DSK correct).
            await Attempt(ch => ChallengeKit.Signed(ch, phone.Id, otherPhone, phone), phone.Id),
            // DSK signature by another device's key (identity correct): the copied-identity-key case.
            await Attempt(ch => ChallengeKit.Signed(ch, phone.Id, phone, otherPhone), phone.Id),
            // Challenge issued for device A, presented for device B (signed by B).
            await Attempt(ch => ChallengeKit.Signed(ch, otherPhone.Id, otherPhone, otherPhone), phone.Id),
            // Signed for another origin (deployment).
            await Attempt(ch => ChallengeKit.Signed(ch, phone.Id, phone, phone, origin: "evil-gdot"), phone.Id),
            // Wrong nonce echoed back.
            await Attempt(ch => ChallengeKit.Signed(ch, phone.Id, phone, phone) with { NonceBase64 = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)) }, phone.Id),
            // Garbage encodings.
            await Attempt(ch => ChallengeKit.Signed(ch, phone.Id, phone, phone) with { IdentitySignatureBase64 = "!!" }, phone.Id),
        };
        Assert.Single(errors.Distinct());

        // A challenge is handed out for unknown devices too (no enumeration), but never verifies.
        var ghost = new KitDevice();
        var errGhost = await Attempt(ch => ChallengeKit.Signed(ch, ghost.Id, ghost, ghost), ghost.Id);
        Assert.Equal(errors[0], errGhost);
        ghost.Dispose();
    }

    [Fact]
    public async Task VetoedAndRevokedDevices_CannotLogIn_AndTheirRefreshDies()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var v2 = acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);
        var bAuth = await ChallengeKit.LoginAsync(_factory, b);

        var v3 = acct.SignMik(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.REVOKE)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3)).StatusCode);

        using var c = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(c, b.Id);
        Assert.Equal(HttpStatusCode.Unauthorized, (await ChallengeKit.VerifyAsync(c, ChallengeKit.Signed(ch, b.Id, b, b))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(bAuth.RefreshToken))).StatusCode);
        using var bClient = ChallengeKit.Authed(_factory, bAuth);
        Assert.Equal(HttpStatusCode.Unauthorized, (await bClient.GetAsync("/v1/devices/me")).StatusCode);
        // The remaining device still logs in.
        await ChallengeKit.LoginAsync(_factory, a);
    }

    [Fact]
    public async Task Refresh_IsRefusedForAnInactiveDevice_AndKillsTheFamily_SEC14()
    {
        // A device logged out (server-side) whose tokens were somehow not revoked.
        using var seed = _factory.CreateClient();
        using var anon = _factory.CreateClient();
        var auth = await seed.RegisterAsync();
        await MutateDeviceAsync(auth.DeviceId, d => d.State = DeviceState.LoggedOut);
        var r = await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth.RefreshToken));
        Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
        using (var scope = _factory.Services.CreateScope())
        {
            Assert.False(await IdentityApi.Db(scope).RefreshTokens.AnyAsync(t => t.DeviceId == auth.DeviceId && t.RevokedAt == null));
        }

        // Same for a device marked revoked.
        var auth2 = await seed.RegisterAsync();
        await MutateDeviceAsync(auth2.DeviceId, d => d.State = DeviceState.Revoked);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth2.RefreshToken))).StatusCode);

        // An active device still refreshes.
        var auth3 = await seed.RegisterAsync();
        Assert.Equal(HttpStatusCode.OK, (await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth3.RefreshToken))).StatusCode);
    }

    [Fact]
    public async Task PendingDevice_LogsIn_ButReceivesNothing_AndCannotTalk_UntilActivated()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var t = acct.NextIssuedAt();
        var v2 = acct.SignDsk(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t), a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);

        var aAuth = await ChallengeKit.LoginAsync(_factory, a);
        var bAuth = await ChallengeKit.LoginAsync(_factory, b); // pending devices may log in…
        using var aClient = ChallengeKit.Authed(_factory, aAuth);
        using var bClient = ChallengeKit.Authed(_factory, bAuth);
        using var anon = _factory.CreateClient();
        var (carolAcct, carolPhone) = await IdentityApi.RegisterAsync(_factory);
        using var carolAccount = carolAcct;
        var carol = await ChallengeKit.LoginAsync(_factory, carolPhone);
        using var carolClient = TestFlows.ClientFor(_factory, carol);

        // …but nobody sees B, nobody can fetch its bundle or message it, 1:1 or group.
        Assert.Equal(HttpStatusCode.OK, (await carolClient.GetAsync($"/v1/users/{acct.AccountId}/devices/{a.Id}/prekey-bundle")).StatusCode);
        var own = await aClient.GetFromJsonAsync<List<DeviceSummaryDto>>("/v1/devices/me");
        Assert.DoesNotContain(own!, d => d.DeviceId == b.Id);
        Assert.Equal(HttpStatusCode.NotFound, (await carolClient.GetAsync($"/v1/users/{acct.AccountId}/devices/{b.Id}/prekey-bundle")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await TestFlows.SendOpaqueAsync(carolClient, bAuth)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await TestFlows.SendOpaqueAsync(aClient, bAuth)).StatusCode); // own devices too
        Assert.Equal(HttpStatusCode.NotFound, (await carolClient.PostAsJsonAsync("/v1/session-resets", new SessionResetRequest(b.Id))).StatusCode);

        var create = await carolClient.PostAsJsonAsync("/v1/groups", SignedGroup.FromKits(carolAcct, carolPhone, [(acct.AccountId, acct.MikPublic)], null));
        create.EnsureSuccessStatusCode();
        var group = (await create.Content.ReadFromJsonAsync<GroupSummaryDto>())!;
        var send = await carolClient.PostAsJsonAsync($"/v1/groups/{group.Id}/messages", new SendGroupMessageRequest(4, Convert.ToBase64String(Encoding.UTF8.GetBytes("g1"))));
        send.EnsureSuccessStatusCode();
        Assert.Equal(1, (await send.Content.ReadFromJsonAsync<SendGroupMessageResponse>())!.FanOutCount); // A only
        Assert.Empty((await bClient.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending"))!);
        Assert.NotEmpty((await aClient.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending"))!);

        // The pending device itself cannot talk to anyone (RequireActiveDevice) …
        Assert.Equal(HttpStatusCode.Forbidden, (await TestFlows.SendOpaqueAsync(bClient, carol)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.GetAsync("/v1/users/search?q=a")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.GetAsync($"/v1/users/{carol.UserId}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.GetAsync($"/v1/users/{carol.UserId}/sealed-capabilities")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.GetAsync($"/v1/users/{carol.UserId}/devices/{carol.DeviceId}/prekey-bundle")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.PostAsJsonAsync($"/v1/groups/{group.Id}/messages", new SendGroupMessageRequest(4, "AAAA"))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.PostAsJsonAsync("/v1/groups", new CreateGroupRequest([carol.UserId], null))).StatusCode);
        // … but may refresh and read its own state.
        Assert.Equal(HttpStatusCode.OK, (await bClient.GetAsync("/v1/devices/me")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(bAuth.RefreshToken))).StatusCode);

        // MIK activates B early → everything flows to B, and B may talk.
        var pendingB = acct.Current!.List.Devices.Single(d => d.DeviceId == b.Id);
        var v3 = acct.SignMik(acct.Body(3, [.. acct.Carried(b.Id), pendingB with { State = DeviceListDeviceState.ACTIVE }]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await bClient.GetAsync("/v1/users/search?q=a")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await bClient.GetAsync($"/v1/users/{carol.UserId}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await bClient.GetAsync($"/v1/users/{carol.UserId}/sealed-capabilities")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await carolClient.GetAsync($"/v1/users/{acct.AccountId}/devices/{b.Id}/prekey-bundle")).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(carolClient, bAuth)).StatusCode);
        send = await carolClient.PostAsJsonAsync($"/v1/groups/{group.Id}/messages", new SendGroupMessageRequest(4, Convert.ToBase64String(Encoding.UTF8.GetBytes("g2"))));
        Assert.Equal(2, (await send.Content.ReadFromJsonAsync<SendGroupMessageResponse>())!.FanOutCount);
        Assert.Equal(2, (await bClient.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending"))!.Count);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bClient, carol)).StatusCode);
    }

    [Fact]
    public async Task PendingDevice_BecomesDeliverable_OnceItsWindowHasPassed()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var t = acct.NextIssuedAt();
        var v2 = acct.SignDsk(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t), a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);
        var bAuth = await ChallengeKit.LoginAsync(_factory, b);
        using var anon = _factory.CreateClient();
        var (carolAcct, carolPhone) = await IdentityApi.RegisterAsync(_factory);
        using var carolAccount = carolAcct;
        var carol = await ChallengeKit.LoginAsync(_factory, carolPhone);
        using var carolClient = TestFlows.ClientFor(_factory, carol);
        Assert.Equal(HttpStatusCode.NotFound, (await TestFlows.SendOpaqueAsync(carolClient, bAuth)).StatusCode);

        // Time-based activation (no new list): simulate the 48h having passed.
        await MutateDeviceAsync(b.Id, d => d.ActivatesAt = DateTimeOffset.UtcNow.AddSeconds(-1));
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(carolClient, bAuth)).StatusCode);
        using var bClient = ChallengeKit.Authed(_factory, bAuth);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bClient, carol)).StatusCode);
    }

    [Fact]
    public void LoginMessage_LayoutIsFixed()
    {
        var nonce = Enumerable.Range(0, 32).Select(i => (byte)i).ToArray();
        var id = Guid.Parse("c1a7e0d2-5b3f-4e8a-9c1d-7f2e4a6b8c0d");
        var m = LoginChallengeMessage.Build(nonce, id, "gdot-chat", 0x0102030405060708);
        var expected = Encoding.UTF8.GetBytes("gdot-login-v1")
            .Concat(nonce)
            .Concat(Convert.FromHexString("c1a7e0d25b3f4e8a9c1d7f2e4a6b8c0d"))
            .Concat(new byte[] { 0, 9 }).Concat(Encoding.UTF8.GetBytes("gdot-chat"))
            .Concat(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8 })
            .ToArray();
        Assert.Equal(expected, m);
        Assert.Throws<ArgumentException>(() => LoginChallengeMessage.Build(new byte[31], id, "x", 0));
    }
}
