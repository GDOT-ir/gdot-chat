using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Security;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-24: integration tests against real PostgreSQL verifying [RequireActiveDevice] on account
/// export/delete and fresh single-use domain-separated device-key step-up verification on
/// DELETE /v1/accounts/me.
/// </summary>
[Collection("Integration")]
public sealed class AccountLifecycleSec24Tests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    private readonly GdotChatWebApplicationFactory _factory;

    public AccountLifecycleSec24Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static string UniqueUsername(string prefix) =>
        $"{prefix}_{Guid.NewGuid():N}"[..24].ToLowerInvariant();

    private static async Task<HttpResponseMessage> DeleteWithBodyAsync(HttpClient client, DeleteAccountRequest body)
    {
        using var req = new HttpRequestMessage(HttpMethod.Delete, "/v1/accounts/me")
        {
            Content = JsonContent.Create(body),
        };
        return await client.SendAsync(req);
    }

    private static DeleteAccountRequest SignDelete(
        LoginChallengeDto ch,
        Guid userId,
        Guid deviceId,
        KitDevice idSigner,
        KitDevice dskSigner,
        string confirmUsername,
        string? origin = null,
        string? domainOverride = null)
    {
        var nonce = Convert.FromBase64String(ch.NonceBase64);
        var msg = domainOverride is null
            ? AccountDeleteChallengeMessage.Build(nonce, userId, deviceId, origin ?? ch.Origin, ch.IssuedAtMs)
            : LoginChallengeMessage.Build(nonce, deviceId, origin ?? ch.Origin, ch.IssuedAtMs);
        return new DeleteAccountRequest(
            confirmUsername,
            ch.ChallengeId,
            ch.NonceBase64,
            Convert.ToBase64String(SignedPreKeySignature.Sign(idSigner.IdentityPrivate, msg)),
            Convert.ToBase64String(dskSigner.SignP256(msg)));
    }

    private async Task<(AuthResultDto Auth, KitAccount Account, KitDevice Device)> RegisterFreshAsync(string prefix)
    {
        var username = UniqueUsername(prefix);
        using var setup = _factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var (acct, dev) = HttpClientExtensions.KitFor(auth.DeviceId);
        return (auth, acct, dev);
    }

    [Fact]
    public void AccountDeleteChallengeMessage_IsDomainSeparatedFromLogin_AndBindsUserDeviceOrigin()
    {
        var nonce = RandomNumberGenerator.GetBytes(32);
        var userA = Guid.NewGuid();
        var userB = Guid.NewGuid();
        var devA = Guid.NewGuid();
        var devB = Guid.NewGuid();
        const long issuedAtMs = 1_766_572_800_000;

        var mDelete = AccountDeleteChallengeMessage.Build(nonce, userA, devA, "gdot-chat", issuedAtMs);
        var mLogin = LoginChallengeMessage.Build(nonce, devA, "gdot-chat", issuedAtMs);

        Assert.StartsWith("gdot-account-delete-v1", Encoding.UTF8.GetString(mDelete), StringComparison.Ordinal);
        Assert.NotEqual(mLogin, mDelete);
        Assert.NotEqual(mDelete, AccountDeleteChallengeMessage.Build(nonce, userB, devA, "gdot-chat", issuedAtMs));
        Assert.NotEqual(mDelete, AccountDeleteChallengeMessage.Build(nonce, userA, devB, "gdot-chat", issuedAtMs));
        Assert.NotEqual(mDelete, AccountDeleteChallengeMessage.Build(nonce, userA, devA, "other-origin", issuedAtMs));
        Assert.NotEqual(mDelete, AccountDeleteChallengeMessage.Build(nonce, userA, devA, "gdot-chat", issuedAtMs + 1));
    }

    [Fact]
    public async Task ExportAndDelete_RejectPendingDevice_With403DevicePending_AndKeepAccountIntact()
    {
        var (acct, primary) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var pending = acct.NewPhone();
        var t = acct.NextIssuedAt();
        var v2 = acct.SignDsk(
            acct.Body(2, [.. acct.Carried(), acct.Entry(pending, acct.Endorse(primary, pending), 2, pending: true, activatesAt: t + H48)], issuedAt: t),
            primary);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, pending.Bundle())).StatusCode);

        var pendingAuth = await ChallengeKit.LoginAsync(_factory, pending);
        using var pendingClient = TestFlows.ClientFor(_factory, pendingAuth);

        // 1. Export must return 403 DEVICE_PENDING.
        var exportRes = await pendingClient.GetAsync("/v1/accounts/me/export");
        var exportBody = await exportRes.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Forbidden, exportRes.StatusCode);
        Assert.Contains("DEVICE_PENDING", exportBody, StringComparison.Ordinal);

        // 2. Delete must return 403 DEVICE_PENDING even with a validly signed challenge from the pending device.
        string pendingUsername;
        using (var lookupScope = _factory.Services.CreateScope())
        {
            var lookupDb = lookupScope.ServiceProvider.GetRequiredService<AppDbContext>();
            pendingUsername = (await lookupDb.Users.AsNoTracking().SingleAsync(u => u.Id == pendingAuth.UserId)).Username;
        }
        using var anon = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(anon, pendingAuth.DeviceId);
        var req = SignDelete(ch, pendingAuth.UserId, pendingAuth.DeviceId, pending, pending, pendingUsername);
        var deleteRes = await DeleteWithBodyAsync(pendingClient, req);
        var deleteBody = await deleteRes.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Forbidden, deleteRes.StatusCode);
        Assert.Contains("DEVICE_PENDING", deleteBody, StringComparison.Ordinal);

        // Account and primary device remain intact.
        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var user = await db.Users.AsNoTracking().SingleAsync(u => u.Id == pendingAuth.UserId);
        Assert.False(user.IsDeleted);
        Assert.Equal(2, await db.Devices.CountAsync(d => d.UserId == pendingAuth.UserId));
    }

    [Fact]
    public async Task DeleteMe_RejectsMissingOrMalformedStepUpFields_With400_WithoutDeleting()
    {
        var validB64Nonce = Convert.ToBase64String(new byte[32]);
        // negative-sig-test: malformed step-up fields must be rejected with 400
        var validB64Sig = Convert.ToBase64String(new byte[64]);

        // Split across two fresh users to stay below the per-user account-delete rate limit (5/window).
        var batches = new Func<string, DeleteAccountRequest>[]
        {
            u => new DeleteAccountRequest(u, Guid.Empty, validB64Nonce, validB64Sig, validB64Sig),
            u => new DeleteAccountRequest(u, Guid.NewGuid(), "", validB64Sig, validB64Sig),
            u => new DeleteAccountRequest(u, Guid.NewGuid(), validB64Nonce, "", validB64Sig),
            u => new DeleteAccountRequest(u, Guid.NewGuid(), validB64Nonce, validB64Sig, ""),
            u => new DeleteAccountRequest(u, Guid.NewGuid(), "not-base64!!!", validB64Sig, validB64Sig),
            u => new DeleteAccountRequest(u, Guid.NewGuid(), Convert.ToBase64String(new byte[16]), validB64Sig, validB64Sig),
        };

        for (var i = 0; i < batches.Length; i += 3)
        {
            var (auth, _, _) = await RegisterFreshAsync($"s24mal{i}");
            using var client = TestFlows.ClientFor(_factory, auth);
            string username;
            using (var scope = _factory.Services.CreateScope())
            {
                var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
                username = (await db.Users.AsNoTracking().SingleAsync(u => u.Id == auth.UserId)).Username;
            }

            foreach (var makeBad in batches.Skip(i).Take(3))
            {
                var res = await DeleteWithBodyAsync(client, makeBad(username));
                Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
            }

            var profileRes = await client.GetAsync($"/v1/users/{auth.UserId}");
            Assert.Equal(HttpStatusCode.OK, profileRes.StatusCode);
        }
    }

    [Fact]
    public async Task DeleteMe_RejectsForgedOrLoginDomainSignatures_With401_AndBurnsChallenge()
    {
        var (authA, _, phoneA) = await RegisterFreshAsync("s24forga");
        var (_, _, phoneOther) = await RegisterFreshAsync("s24forgb");
        using var clientA = TestFlows.ClientFor(_factory, authA);
        using var anon = _factory.CreateClient();

        string usernameA;
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            usernameA = (await db.Users.AsNoTracking().SingleAsync(u => u.Id == authA.UserId)).Username;
        }

        // Case 1: Wrong XEdDSA identity signature.
        var ch1 = await ChallengeKit.ChallengeAsync(anon, authA.DeviceId);
        var badId = SignDelete(ch1, authA.UserId, authA.DeviceId, phoneOther, phoneA, usernameA);
        Assert.Equal(HttpStatusCode.Unauthorized, (await DeleteWithBodyAsync(clientA, badId)).StatusCode);

        // Retrying the same challenge with the valid signature must FAIL (challenge burnt on first attempt).
        var validOnCh1 = SignDelete(ch1, authA.UserId, authA.DeviceId, phoneA, phoneA, usernameA);
        Assert.Equal(HttpStatusCode.Unauthorized, (await DeleteWithBodyAsync(clientA, validOnCh1)).StatusCode);

        // Case 2: Wrong hardware DSK P-256 signature.
        var ch2 = await ChallengeKit.ChallengeAsync(anon, authA.DeviceId);
        var badDsk = SignDelete(ch2, authA.UserId, authA.DeviceId, phoneA, phoneOther, usernameA);
        Assert.Equal(HttpStatusCode.Unauthorized, (await DeleteWithBodyAsync(clientA, badDsk)).StatusCode);

        // Case 3: Valid signatures over gdot-login-v1 (cross-domain replay attempt) rejected.
        var ch3 = await ChallengeKit.ChallengeAsync(anon, authA.DeviceId);
        var loginDomain = SignDelete(ch3, authA.UserId, authA.DeviceId, phoneA, phoneA, usernameA, domainOverride: "gdot-login-v1");
        Assert.Equal(HttpStatusCode.Unauthorized, (await DeleteWithBodyAsync(clientA, loginDomain)).StatusCode);

        // Account stays intact.
        var profileRes = await clientA.GetAsync($"/v1/users/{authA.UserId}");
        Assert.Equal(HttpStatusCode.OK, profileRes.StatusCode);
    }

    [Fact]
    public async Task DeleteMe_RejectsChallengeIssuedForAnotherUserOrAnotherDevice_With401()
    {
        var (authA1, _, phoneA1) = await RegisterFreshAsync("s24xusr");
        var authA2 = await TestFlows.LinkSecondDeviceAsync(_factory, authA1);
        var (authB, _, _) = await RegisterFreshAsync("s24xoth");

        using var clientA1 = TestFlows.ClientFor(_factory, authA1);
        using var anon = _factory.CreateClient();

        string usernameA;
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            usernameA = (await db.Users.AsNoTracking().SingleAsync(u => u.Id == authA1.UserId)).Username;
        }

        // Challenge issued for another user's device.
        var chOtherUser = await ChallengeKit.ChallengeAsync(anon, authB.DeviceId);
        var reqOtherUser = SignDelete(chOtherUser, authA1.UserId, authA1.DeviceId, phoneA1, phoneA1, usernameA);
        Assert.Equal(HttpStatusCode.Unauthorized, (await DeleteWithBodyAsync(clientA1, reqOtherUser)).StatusCode);

        // Challenge issued for this user's OTHER active device (A2), submitted by A1.
        var chOtherDev = await ChallengeKit.ChallengeAsync(anon, authA2.DeviceId);
        var reqOtherDev = SignDelete(chOtherDev, authA1.UserId, authA1.DeviceId, phoneA1, phoneA1, usernameA);
        Assert.Equal(HttpStatusCode.Unauthorized, (await DeleteWithBodyAsync(clientA1, reqOtherDev)).StatusCode);

        // Account remains intact.
        Assert.Equal(HttpStatusCode.OK, (await clientA1.GetAsync($"/v1/users/{authA1.UserId}")).StatusCode);
    }

    [Fact]
    public async Task DeleteMe_RejectsReplayedOrExpiredChallenge_With401()
    {
        var (auth, _, phone) = await RegisterFreshAsync("s24rep");
        using var client = TestFlows.ClientFor(_factory, auth);
        using var anon = _factory.CreateClient();

        string username;
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            username = (await db.Users.AsNoTracking().SingleAsync(u => u.Id == auth.UserId)).Username;
        }

        // 1. Challenge already consumed by POST /v1/auth/verify cannot be replayed for deletion.
        var loginCh = await ChallengeKit.ChallengeAsync(anon, auth.DeviceId);
        var loginRes = await ChallengeKit.VerifyAsync(anon, ChallengeKit.Signed(loginCh, auth.DeviceId, phone, phone));
        Assert.Equal(HttpStatusCode.OK, loginRes.StatusCode);

        var replayReq = SignDelete(loginCh, auth.UserId, auth.DeviceId, phone, phone, username);
        Assert.Equal(HttpStatusCode.Unauthorized, (await DeleteWithBodyAsync(client, replayReq)).StatusCode);

        // 2. Expired challenge cannot be used for deletion.
        var expCh = await ChallengeKit.ChallengeAsync(anon, auth.DeviceId);
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.AuthChallenges.SingleAsync(c => c.Id == expCh.ChallengeId);
            row.ExpiresAt = DateTimeOffset.UtcNow.AddSeconds(-10);
            await db.SaveChangesAsync();
        }
        var expReq = SignDelete(expCh, auth.UserId, auth.DeviceId, phone, phone, username);
        Assert.Equal(HttpStatusCode.Unauthorized, (await DeleteWithBodyAsync(client, expReq)).StatusCode);

        // Account remains intact.
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync($"/v1/users/{auth.UserId}")).StatusCode);
    }

    [Fact]
    public async Task DeleteMe_SucceedsForActiveDevice_WithFreshValidStepUpProof()
    {
        var (auth, _, phone) = await RegisterFreshAsync("s24ok");
        using var client = TestFlows.ClientFor(_factory, auth);
        using var anon = _factory.CreateClient();

        string username;
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            username = (await db.Users.AsNoTracking().SingleAsync(u => u.Id == auth.UserId)).Username;
        }

        var ch = await ChallengeKit.ChallengeAsync(anon, auth.DeviceId);
        var req = SignDelete(ch, auth.UserId, auth.DeviceId, phone, phone, username);
        var res = await DeleteWithBodyAsync(client, req);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var payload = await res.Content.ReadFromJsonAsync<DeleteAccountResponse>();
        Assert.NotNull(payload);
        Assert.True(payload!.Deleted);

        // Confirm account tombstoned and old token rejected.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var user = await db.Users.AsNoTracking().SingleAsync(u => u.Id == auth.UserId);
            Assert.True(user.IsDeleted);
            Assert.Equal(0, await db.Devices.CountAsync(d => d.UserId == auth.UserId));
            Assert.Equal(0, await db.AuthChallenges.CountAsync(c => c.DeviceId == auth.DeviceId));
        }
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/v1/accounts/me/export")).StatusCode);
    }
}
