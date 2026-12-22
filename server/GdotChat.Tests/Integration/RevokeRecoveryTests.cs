using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Domain.Enums;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Phase 1 step 10 API tests: revoke by MIK (and not by DSK), signed self-removal (logout),
/// identity-key rotation, and account recovery from the MIK. Every test makes its own accounts.
/// </summary>
[Collection("Integration")]
public sealed class RevokeRecoveryTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public RevokeRecoveryTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private async Task<(KitAccount Acct, KitDevice A, KitDevice B, AuthResultDto AAuth, AuthResultDto BAuth)> TwoDevicesAsync()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        var b = acct.NewPhone();
        var v2 = acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);
        return (acct, a, b, await ChallengeKit.LoginAsync(_factory, a), await ChallengeKit.LoginAsync(_factory, b));
    }

    private async Task<DeviceState> StateAsync(Guid deviceId)
    {
        using var scope = _factory.Services.CreateScope();
        return (await IdentityApi.Db(scope).Devices.AsNoTracking().SingleAsync(d => d.Id == deviceId)).State;
    }

    private async Task AssertDeadAsync(AuthResultDto auth)
    {
        using var c = TestFlows.ClientFor(_factory, auth);
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.GetAsync("/v1/devices/me")).StatusCode);
        using var anon = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth.RefreshToken))).StatusCode);
    }

    [Fact]
    public async Task RevokeByDsk_IsForbidden_403()
    {
        var (acct, a, b, _, bAuth) = await TwoDevicesAsync();
        using var _ = acct;
        var v3 = acct.SignDsk(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.REVOKE)]), a);
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3);
        Assert.Equal(HttpStatusCode.Forbidden, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.DskCannotRevoke, await IdentityApi.ErrorAsync(r));
        Assert.Equal(DeviceState.Active, await StateAsync(b.Id));
        using var c = TestFlows.ClientFor(_factory, bAuth);
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/v1/devices/me")).StatusCode);
    }

    [Fact]
    public async Task RevokeByMik_KillsTokensAndMailboxImmediately()
    {
        var (acct, _, b, aAuth, bAuth) = await TwoDevicesAsync();
        using var _ = acct;
        using var friend = TestFlows.ClientFor(_factory, await _factory.CreateClient().RegisterAsync());
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(friend, bAuth)).StatusCode);

        var v3 = acct.SignMik(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.REVOKE)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3)).StatusCode);

        Assert.Equal(DeviceState.Revoked, await StateAsync(b.Id));
        await AssertDeadAsync(bAuth);
        using (var scope = _factory.Services.CreateScope())
            Assert.False(await IdentityApi.Db(scope).MessageEnvelopes.AnyAsync(e => e.RecipientDeviceId == b.Id));
        // The revoked device is no longer addressable; the remaining one is untouched.
        Assert.NotEqual(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(friend, bAuth)).StatusCode);
        using var a = TestFlows.ClientFor(_factory, aAuth);
        Assert.Equal(HttpStatusCode.OK, (await a.GetAsync("/v1/devices/me")).StatusCode);
    }

    [Fact]
    public async Task SignedLogout_DeviceRemovesItselfWithItsDsk_ButNoOtherDevice()
    {
        var (acct, a, b, aAuth, bAuth) = await TwoDevicesAsync();
        using var _ = acct;
        // B may not remove A…
        var bad = acct.SignDsk(acct.Body(3, acct.Carried(a.Id), [new RemovedDevice(a.Id, RemovalReason.REVOKE)]), b);
        Assert.Equal(HttpStatusCode.Forbidden, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, bad)).StatusCode);
        // …but B may remove itself (signed logout).
        var self = acct.SignDsk(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.REVOKE)]), b);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, self)).StatusCode);
        Assert.Equal(DeviceState.Revoked, await StateAsync(b.Id));
        await AssertDeadAsync(bAuth);
        Assert.Equal(DeviceState.Active, await StateAsync(a.Id));
        // The account's list now lists only A (what contacts see).
        using var reader = TestFlows.ClientFor(_factory, aAuth);
        var lists = (await reader.GetFromJsonAsync<List<StoredDeviceListDto>>($"/v1/accounts/{acct.AccountId}/device-lists?fromVersion=3"))!;
        var latest = DeviceListCodec.DecodeSigned(Convert.FromBase64String(lists.Single().SignedDeviceListBase64));
        Assert.Equal([a.Id], latest.List.Devices.Select(d => d.DeviceId));
    }

    [Fact]
    public async Task IdentityKeyRotation_ByMik_ReplacesTheBundle_AndTheLoginKey()
    {
        var (acct, a, b, aAuth, _) = await TwoDevicesAsync();
        using var _ = acct;
        var oldIdentity = b.IdentityKey;
        var oldPrivate = b.IdentityPrivate;
        b.Rekey();
        var rekeyed = acct.Entry(b, acct.MikCert(b), 2);

        // Without the new bundle the server refuses (the old SPK is signed by the old key).
        var noBundle = acct.SignMik(acct.Body(3, [.. acct.Carried(b.Id), rekeyed]));
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, noBundle);
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith("BUNDLES_MISMATCH", await IdentityApi.ErrorAsync(r));
        // A device key cannot re-key (DSK-signed).
        var byDsk = acct.SignDsk(acct.Body(3, [.. acct.Carried(b.Id), rekeyed]), a);
        r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, byDsk, b.Bundle());
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.DeviceImmutableChanged, await IdentityApi.ErrorAsync(r));

        var bundle = b.Bundle(otks: 4);
        var ok = acct.SignMik(acct.Body(3, [.. acct.Carried(b.Id), rekeyed]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, ok, bundle)).StatusCode);

        // Contacts now get the new identity key and the new signed prekey.
        using var reader = TestFlows.ClientFor(_factory, aAuth);
        var served = (await reader.GetFromJsonAsync<PreKeyBundleDto>($"/v1/users/{acct.AccountId}/devices/{b.Id}/prekey-bundle"))!;
        Assert.Equal(Convert.ToBase64String(b.IdentityKey), served.IdentityKeyPublicBase64);
        Assert.Equal(bundle.SignedPreKey.PublicKeyBase64, served.SignedPreKey.PublicKeyBase64);
        using (var scope = _factory.Services.CreateScope())
            Assert.Equal(4, await IdentityApi.Db(scope).OneTimePreKeys.CountAsync(k => k.DeviceId == b.Id && !k.IsConsumed) + 1);

        // Login: the new identity key works, the old one does not.
        await ChallengeKit.LoginAsync(_factory, b);
        using var c = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(c, b.Id);
        var msg = ChallengeKit.Message(ch, b.Id);
        var stale = new VerifyChallengeRequest(ch.ChallengeId, b.Id, ch.NonceBase64,
            Convert.ToBase64String(GdotChat.Application.Security.SignedPreKeySignature.Sign(oldPrivate, msg)),
            Convert.ToBase64String(b.SignP256(msg)));
        Assert.Equal(HttpStatusCode.Unauthorized, (await ChallengeKit.VerifyAsync(c, stale)).StatusCode);
        Assert.NotEqual(oldIdentity, b.IdentityKey);
    }

    [Fact]
    public async Task RecoveryLookup_ByMik_404Unknown_400Malformed_OkKnown()
    {
        using var c = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.NotFound, (await c.GetAsync($"/v1/accounts/recovery?mik={Uri.EscapeDataString(TestData.B64(32))}")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.GetAsync("/v1/accounts/recovery?mik=not-base64!")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.GetAsync($"/v1/accounts/recovery?mik={Uri.EscapeDataString(TestData.B64(16))}")).StatusCode);

        var (acct, _, _, _, _) = await TwoDevicesAsync();
        using var _a = acct;
        var found = (await c.GetFromJsonAsync<RecoveryLookupDto>($"/v1/accounts/recovery?mik={Uri.EscapeDataString(Convert.ToBase64String(acct.MikPublic))}"))!;
        Assert.Equal(acct.AccountId, found.UserId);
        Assert.Equal(2, found.Version);
        Assert.Equal(KitAccount.B64(acct.Current!), found.SignedDeviceListBase64);
        Assert.False(string.IsNullOrEmpty(found.Username));
    }

    [Fact]
    public async Task Recovery_NewPhoneReplacesEveryOldDevice_AndRotatesTheUsk()
    {
        var (acct, a, b, aAuth, bAuth) = await TwoDevicesAsync();
        using var _ = acct;
        // An attacker's device waits in its 48 h window (endorsed by A's DSK).
        var attacker = acct.NewPhone();
        var t = acct.NextIssuedAt();
        var v3 = acct.SignDsk(acct.Body(3, [.. acct.Carried(), acct.Entry(attacker, acct.Endorse(a, attacker), 3, pending: true, activatesAt: t + DeviceListValidator.PendingWindowMs)], issuedAt: t), a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3, attacker.Bundle())).StatusCode);

        // New phone: only the 24 words (the MIK). Lookup → build the recovery list → submit → log in.
        using var anon = _factory.CreateClient();
        var found = (await anon.GetFromJsonAsync<RecoveryLookupDto>($"/v1/accounts/recovery?mik={Uri.EscapeDataString(Convert.ToBase64String(acct.MikPublic))}"))!;
        var current = DeviceListCodec.DecodeSigned(Convert.FromBase64String(found.SignedDeviceListBase64));
        var fresh = acct.NewPhone();
        acct.RotateUsk(KitAccount.NewEdKey());
        var removed = current.List.Devices
            .Select(d => new RemovedDevice(d.DeviceId, d.State == DeviceListDeviceState.PENDING ? RemovalReason.VETO : RemovalReason.REVOKE))
            .ToList();
        var recovery = acct.SignMik(acct.Body(found.Version + 1, [acct.Entry(fresh, acct.MikCert(fresh), found.Version + 1)], removed));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, recovery, fresh.Bundle())).StatusCode);

        var freshAuth = await ChallengeKit.LoginAsync(_factory, fresh);
        Assert.Equal(acct.AccountId, freshAuth.UserId);
        Assert.Equal(DeviceState.Revoked, await StateAsync(a.Id));
        Assert.Equal(DeviceState.Revoked, await StateAsync(b.Id));
        Assert.Equal(DeviceState.Vetoed, await StateAsync(attacker.Id));
        await AssertDeadAsync(aAuth);
        await AssertDeadAsync(bAuth);
        using (var scope = _factory.Services.CreateScope())
        {
            var user = await IdentityApi.Db(scope).Users.AsNoTracking().SingleAsync(u => u.Id == acct.AccountId);
            Assert.Equal(acct.UskPublic, user.UserSigningKey);
        }
        // Old devices can never log in again.
        using var c = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(c, a.Id);
        Assert.Equal(HttpStatusCode.Unauthorized, (await ChallengeKit.VerifyAsync(c, ChallengeKit.Signed(ch, a.Id, a, a))).StatusCode);
    }

    [Fact]
    public async Task Recovery_WithAWrongMik_IsForbidden_403()
    {
        var (acct, a, b, _, _) = await TwoDevicesAsync();
        using var _ = acct;
        using var impostor = new KitAccount(acct.AccountId);
        var fresh = impostor.NewPhone();
        var prevHash = DeviceListHashing.ListHash(acct.Current!.Body);
        var list = impostor.SignMik(impostor.Body(
            3,
            [impostor.Entry(fresh, impostor.MikCert(fresh), 3)],
            [new RemovedDevice(a.Id, RemovalReason.REVOKE), new RemovedDevice(b.Id, RemovalReason.REVOKE)],
            prevHash: prevHash));
        using var c = _factory.CreateClient();
        var r = await IdentityApi.SubmitAsync(c, acct.AccountId, list, fresh.Bundle());
        Assert.Equal(HttpStatusCode.Forbidden, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.MikChanged, await IdentityApi.ErrorAsync(r));
        Assert.Equal(DeviceState.Active, await StateAsync(a.Id));
        Assert.Equal(DeviceState.Active, await StateAsync(b.Id));
    }

    [Fact]
    public async Task StandaloneUskRotation_ByMik_AcceptedAndUpdatesUserSigningKey()
    {
        var (acct, a, b, _, _) = await TwoDevicesAsync();
        using var _ = acct;
        var prevUsk = acct.UskPublic;
        acct.RotateUsk(KitAccount.NewEdKey());
        var resealed = acct.Carried().Select(d => d with { EncName = [9, 8, 7, .. BitConverter.GetBytes(d.DeviceId.GetHashCode())] }).ToList();
        var v3 = acct.SignMik(acct.Body(3, resealed, removed: []));

        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        Assert.Equal(DeviceState.Active, await StateAsync(a.Id));
        Assert.Equal(DeviceState.Active, await StateAsync(b.Id));
        using var scope = _factory.Services.CreateScope();
        var user = await IdentityApi.Db(scope).Users.AsNoTracking().SingleAsync(u => u.Id == acct.AccountId);
        Assert.NotEqual(prevUsk, user.UserSigningKey);
        Assert.Equal(acct.UskPublic, user.UserSigningKey);
        Assert.Equal(3, user.CurrentDeviceListVersion);
    }

    [Fact]
    public async Task StandaloneUskRotation_RejectedForDsk_Dsk2_UnresealedNames_AndBadCert()
    {
        var (acct, a, b, _, _) = await TwoDevicesAsync();
        using var _ = acct;
        var prevUskPub = acct.UskPublic;
        var originalCarried = acct.Carried();
        var resealed = originalCarried.Select(d => d with { EncName = [4, 5, 6] }).ToList();

        acct.RotateUsk(KitAccount.NewEdKey());

        // Single DSK cannot rotate the USK.
        var byDsk = acct.SignDsk(acct.Body(3, resealed, removed: []), a);
        var rDsk = await IdentityApi.SubmitAsync(_factory.CreateClient(), acct.AccountId, byDsk);
        Assert.Equal(HttpStatusCode.BadRequest, rDsk.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.UskChangeNeedsMik, await IdentityApi.ErrorAsync(rDsk));

        // Two-device co-signer (DSK2) cannot rotate the USK either.
        var byDsk2 = acct.SignDsk2(acct.Body(3, resealed, removed: []), a, b);
        var rDsk2 = await IdentityApi.SubmitAsync(_factory.CreateClient(), acct.AccountId, byDsk2);
        Assert.Equal(HttpStatusCode.BadRequest, rDsk2.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.UskChangeNeedsMik, await IdentityApi.ErrorAsync(rDsk2));

        // MIK-signed rotation that leaves device names un-resealed is rejected.
        var unresealed = acct.SignMik(acct.Body(3, originalCarried, removed: []));
        var rUnresealed = await IdentityApi.SubmitAsync(_factory.CreateClient(), acct.AccountId, unresealed);
        Assert.Equal(HttpStatusCode.BadRequest, rUnresealed.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.UskRotationNamesNotResealed, await IdentityApi.ErrorAsync(rUnresealed));

        // MIK-signed rotation with invalid uskCertSig is rejected.
        var badCert = acct.SignEd(acct.Mik, DeviceListHashing.UskCertMessage(acct.AccountId, acct.UskPublic));
        badCert[0] ^= 0xff;
        var withBadCert = acct.SignMik(acct.Body(3, resealed, removed: [], uskCertSig: badCert));
        var rBadCert = await IdentityApi.SubmitAsync(_factory.CreateClient(), acct.AccountId, withBadCert);
        Assert.Equal(HttpStatusCode.BadRequest, rBadCert.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.BadCert, await IdentityApi.ErrorAsync(rBadCert));

        // Server state stays unchanged.
        using var scope = _factory.Services.CreateScope();
        var user = await IdentityApi.Db(scope).Users.AsNoTracking().SingleAsync(u => u.Id == acct.AccountId);
        Assert.Equal(prevUskPub, user.UserSigningKey);
        Assert.Equal(2, user.CurrentDeviceListVersion);
    }

    [Fact]
    public async Task DeviceRename_ByDsk_AcceptedAndPersistsEncName()
    {
        var (acct, a, b, _, _) = await TwoDevicesAsync();
        using var _ = acct;
        var prevUskPub = acct.UskPublic;
        var originalB = acct.Carried().Single(d => d.DeviceId == b.Id);
        byte[] newEncName = [11, 22, 33, 44, 55, 66, 77, 88];
        var updatedDevices = acct.Carried()
            .Select(d => d.DeviceId == a.Id ? d with { EncName = newEncName } : d)
            .ToList();
        var v3 = acct.SignDsk(acct.Body(3, updatedDevices, removed: []), a);

        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);

        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        var user = await db.Users.AsNoTracking().SingleAsync(u => u.Id == acct.AccountId);
        Assert.Equal(3, user.CurrentDeviceListVersion);
        Assert.Equal(prevUskPub, user.UserSigningKey);

        var storedV3 = await db.DeviceLists.AsNoTracking()
            .SingleAsync(v => v.UserId == acct.AccountId && v.Version == 3);
        var parsed = DeviceListCodec.DecodeSigned(storedV3.SignedEnvelope);
        Assert.Equal(newEncName, parsed.List.Devices.Single(d => d.DeviceId == a.Id).EncName);
        Assert.Equal(originalB.EncName, parsed.List.Devices.Single(d => d.DeviceId == b.Id).EncName);
    }
}
