using Microsoft.AspNetCore.Mvc.Testing;
using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>Phase 1 step 4: POST/GET v1/accounts/{id}/device-lists. Fresh MIK account per test.</summary>
[Collection("Integration")]
public sealed class DeviceListTests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    /// <summary>Identity flag ON (MIK accounts, challenge login, no passwords).</summary>
    private readonly WebApplicationFactory<Program> _factory;

    public DeviceListTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory.IdentityHost;
    }

    private async Task<long> ServerVersionAsync(Guid userId)
    {
        using var scope = _factory.Services.CreateScope();
        return (await IdentityApi.Db(scope).Users.AsNoTracking().SingleAsync(u => u.Id == userId)).CurrentDeviceListVersion;
    }

    private async Task<Device> DeviceAsync(Guid id)
    {
        using var scope = _factory.Services.CreateScope();
        return await IdentityApi.Db(scope).Devices.AsNoTracking().SingleAsync(d => d.Id == id);
    }

    [Fact]
    public async Task DskAddsPendingDevice_WithExact48hWindow_ThenMikActivatesEarly()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone(HwLevel.SE);
        var t = acct.NextIssuedAt();
        var v2 = acct.SignDsk(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t), a);
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle());
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        var res = (await r.Content.ReadFromJsonAsync<SubmitDeviceListResult>())!;
        Assert.Equal(2, res.Version);
        var row = await DeviceAsync(b.Id);
        Assert.Equal(DeviceState.Pending, row.State);
        Assert.Equal(t + H48, row.ActivatesAt!.Value.ToUnixTimeMilliseconds());
        Assert.Equal(DeviceHardwareLevel.SecureEnclave, row.HardwareLevel);
        Assert.Equal(2, row.AddedInVersion);

        var pendingB = acct.Current!.List.Devices.Single(d => d.DeviceId == b.Id);
        var v3 = acct.SignMik(acct.Body(3, [.. acct.Carried(b.Id), pendingB with { State = DeviceListDeviceState.ACTIVE }]));
        r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        row = await DeviceAsync(b.Id);
        Assert.Equal(DeviceState.Active, row.State);
        Assert.Equal(t + H48, row.ActivatesAt!.Value.ToUnixTimeMilliseconds()); // the window is part of history
        Assert.Equal(3, await ServerVersionAsync(acct.AccountId));
    }

    [Fact]
    public async Task InstantAdd_ByOneDsk_Rejected_ByMik_Accepted()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var byDsk = acct.SignDsk(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2)]), a);
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, byDsk, b.Bundle());
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.InstantAddNeedsMikOrTwoDevices, await IdentityApi.ErrorAsync(r));

        var byMik = acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)]));
        r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, byMik, b.Bundle());
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        Assert.Equal(DeviceState.Active, (await DeviceAsync(b.Id)).State);
    }

    [Fact]
    public async Task InstantAdd_ByTwoDevices_Accepted()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct,
            acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)])), b.Bundle())).StatusCode);
        var c = acct.NewPhone();
        var v3 = acct.SignDsk2(acct.Body(3, [.. acct.Carried(), acct.Entry(c, acct.Endorse(a, c), 3)]), a, b);
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3, c.Bundle());
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        Assert.Equal(DeviceState.Active, (await DeviceAsync(c.Id)).State);
    }

    [Fact]
    public async Task VersionGap_400_Replay_409()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var gap = acct.SignMik(acct.Body(3, acct.Carried()));
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, gap);
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.VersionNotNext, await IdentityApi.ErrorAsync(r));

        var v1 = acct.Current!;
        var v2 = acct.SignMik(acct.Body(2, acct.Carried()));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2)).StatusCode);
        using var client = _factory.CreateClient();
        foreach (var replay in new[] { v1, v2 })
        {
            r = await IdentityApi.SubmitAsync(client, acct.AccountId, replay);
            Assert.Equal(HttpStatusCode.Conflict, r.StatusCode);
            Assert.StartsWith("STALE_VERSION", await IdentityApi.ErrorAsync(r));
        }
        Assert.Equal(2, await ServerVersionAsync(acct.AccountId));
    }

    [Fact]
    public async Task WrongPrevHash_400()
    {
        var (acct, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = acct;
        var v2 = acct.SignMik(acct.Body(2, acct.Carried(), prevHash: System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)));
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2);
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.PrevHashMismatch, await IdentityApi.ErrorAsync(r));
        Assert.Equal(1, await ServerVersionAsync(acct.AccountId));
    }

    [Fact]
    public async Task WrongMikSignature_OnTransition_400()
    {
        var (acct, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = acct;
        using var other = KitAccount.NewEdKey();
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, acct.SignMik(acct.Body(2, acct.Carried()), signingKey: other));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.BadSignature, await IdentityApi.ErrorAsync(r));
    }

    [Fact]
    public async Task DskRevoke_403_MikRevoke_KillsDevice()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct,
            acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)])), b.Bundle())).StatusCode);

        var byDsk = acct.SignDsk(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.REVOKE)]), a);
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, byDsk);
        Assert.Equal(HttpStatusCode.Forbidden, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.DskCannotRevoke, await IdentityApi.ErrorAsync(r));
        Assert.Equal(DeviceState.Active, (await DeviceAsync(b.Id)).State);

        var byMik = acct.SignMik(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.REVOKE)]));
        r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, byMik);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        var row = await DeviceAsync(b.Id);
        Assert.Equal(DeviceState.Revoked, row.State);
        using var scope = _factory.Services.CreateScope();
        Assert.Equal(0, await IdentityApi.Db(scope).OneTimePreKeys.CountAsync(k => k.DeviceId == b.Id));
    }

    [Fact]
    public async Task VetoPendingDevice_ByDsk_Accepted()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var t = acct.NextIssuedAt();
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct,
            acct.SignDsk(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t), a),
            b.Bundle())).StatusCode);
        var veto = acct.SignDsk(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.VETO)]), a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, veto)).StatusCode);
        var row = await DeviceAsync(b.Id);
        Assert.Equal(DeviceState.Vetoed, row.State);
    }

    [Fact]
    public async Task Dsk2_SameDeviceTwice_400()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct,
            acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)])), b.Bundle())).StatusCode);

        var good = acct.SignDsk2(acct.Body(3, acct.Carried()), a, b);
        var bytes = DeviceListCodec.EncodeSigned(good.Body, good.Signer, good.Sigs);
        // [format][kind][idA 16][idB 16]…: make idB == idA, and A's signature twice.
        Array.Copy(bytes, 2, bytes, 18, 16);
        var sigA = bytes.AsSpan(bytes.Length - 128, 64).ToArray();
        sigA.CopyTo(bytes, bytes.Length - 64);
        using var c = _factory.CreateClient();
        var r = await c.PostAsJsonAsync($"/v1/accounts/{acct.AccountId}/device-lists",
            new SubmitDeviceListRequest(Convert.ToBase64String(bytes), []));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.Equal(2, await ServerVersionAsync(acct.AccountId));
    }

    [Fact]
    public async Task AddedDeviceBundles_MustMatchAddedDevices()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var v2 = acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)]));
        var r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2); // no bundle
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith("BUNDLES_MISMATCH", await IdentityApi.ErrorAsync(r));
        r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle(), acct.NewPhone().Bundle()); // extra bundle
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        r = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle(badSpk: true));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.Equal(1, await ServerVersionAsync(acct.AccountId));
        using var scope = _factory.Services.CreateScope();
        Assert.False(await IdentityApi.Db(scope).Devices.AnyAsync(d => d.Id == b.Id));
    }

    [Fact]
    public async Task UnknownAccount_404_RouteMismatch_400()
    {
        using var stranger = new KitAccount();
        var (v1, _) = stranger.Genesis();
        using var c = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.NotFound, (await IdentityApi.SubmitAsync(c, stranger.AccountId, v1)).StatusCode);

        // Another existing account's route with this list → accountId mismatch.
        var other = await c.RegisterAsync();
        Assert.Equal(HttpStatusCode.BadRequest, (await IdentityApi.SubmitAsync(c, other.UserId, v1)).StatusCode);
    }

    [Fact]
    public async Task ConcurrentSubmissionsOfSameVersion_ExactlyOneWins()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        // Eight different, individually valid v2 lists (each adds another phone by MIK).
        var candidates = Enumerable.Range(0, 8).Select(_ =>
        {
            var p = acct.NewPhone();
            return (List: acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(p, acct.MikCert(p), 2)])), Bundle: p.Bundle());
        }).ToList();
        var clients = candidates.Select(_ => _factory.CreateClient()).ToList();
        var responses = await Task.WhenAll(candidates.Select((x, i) => IdentityApi.SubmitAsync(clients[i], acct.AccountId, x.List, x.Bundle)));
        foreach (var cl in clients) cl.Dispose();

        Assert.Equal(1, responses.Count(r => r.StatusCode == HttpStatusCode.OK));
        Assert.All(responses.Where(r => r.StatusCode != HttpStatusCode.OK), r => Assert.Equal(HttpStatusCode.Conflict, r.StatusCode));
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        Assert.Equal(2, await db.DeviceLists.CountAsync(l => l.UserId == acct.AccountId));
        Assert.Equal(2, await db.Devices.CountAsync(d => d.UserId == acct.AccountId));
        Assert.Equal(2, await db.KtLeaves.CountAsync(l => l.UserId == acct.AccountId));
        Assert.Equal(2, await ServerVersionAsync(acct.AccountId));
    }

    [Fact]
    public async Task DeviceListsTable_RejectsUpdateDeleteTruncate()
    {
        var (acct, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = acct;
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        var id = acct.AccountId;
        var update = await Assert.ThrowsAnyAsync<Exception>(() =>
            db.Database.ExecuteSqlAsync($"""UPDATE device_lists SET "Version" = 99 WHERE "UserId" = {id}"""));
        Assert.Contains("append-only", update.Message);
        var delete = await Assert.ThrowsAnyAsync<Exception>(() =>
            db.Database.ExecuteSqlAsync($"""DELETE FROM device_lists WHERE "UserId" = {id}"""));
        Assert.Contains("append-only", delete.Message);
        var truncate = await Assert.ThrowsAnyAsync<Exception>(() => db.Database.ExecuteSqlRawAsync("TRUNCATE device_lists CASCADE"));
        Assert.Contains("append-only", truncate.Message);
        Assert.Equal(1, await db.DeviceLists.CountAsync(l => l.UserId == id && l.Version == 1));
    }

    [Fact]
    public async Task GetDeviceLists_RequiresAuth_ReturnsChainInOrder()
    {
        var (acct, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = acct;
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, acct.SignMik(acct.Body(2, acct.Carried())))).StatusCode);
        using var anon = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.GetAsync($"/v1/accounts/{acct.AccountId}/device-lists")).StatusCode);

        using var authed = await IdentityApi.AuthedClientAsync(_factory);
        var lists = (await authed.GetFromJsonAsync<List<StoredDeviceListDto>>($"/v1/accounts/{acct.AccountId}/device-lists"))!;
        Assert.Equal([1L, 2L], lists.Select(l => l.Version));
        var chain = lists.Select(l => DeviceListCodec.DecodeSigned(Convert.FromBase64String(l.SignedDeviceListBase64))).ToList();
        Assert.True(DeviceListValidator.Validate(null, chain[0]).Ok);
        Assert.True(DeviceListValidator.Validate(chain[0], chain[1]).Ok);
        Assert.Equal(acct.Current!.Body, chain[1].Body);
        var from2 = (await authed.GetFromJsonAsync<List<StoredDeviceListDto>>($"/v1/accounts/{acct.AccountId}/device-lists?fromVersion=2"))!;
        Assert.Single(from2);
    }

    // ───────────────────────────── SEC-110 ─────────────────────────────

    private async Task SeedDeliveryCredentialsAsync(Guid deviceId)
    {
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        var d = await db.Devices.AsTracking().SingleAsync(x => x.Id == deviceId);
        d.DeliveryAccessKeyHash = System.Security.Cryptography.RandomNumberGenerator.GetBytes(32);
        d.AllowUnidentifiedFromAnyone = true;
        await db.SaveChangesAsync();
        Assert.True(await db.SignedPreKeys.AnyAsync(k => k.DeviceId == deviceId));
    }

    private async Task AssertDeliveryCredentialsClearedAsync(Guid deviceId, DeviceState expected)
    {
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == deviceId);
        Assert.Equal(expected, row.State);
        Assert.Null(row.DeliveryAccessKeyHash);
        Assert.False(row.AllowUnidentifiedFromAnyone);
        Assert.Equal(0, await db.SignedPreKeys.CountAsync(k => k.DeviceId == deviceId));
    }

    [Fact]
    public async Task SEC110_MikRevoke_ClearsDeliveryKey_UnidentifiedFlag_AndSignedPreKeys()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _a = acct;
        var b = acct.NewPhone();
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct,
            acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)])), b.Bundle())).StatusCode);
        await SeedDeliveryCredentialsAsync(b.Id);
        var signerId = a.Id;

        var byMik = acct.SignMik(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.REVOKE)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, byMik)).StatusCode);
        await AssertDeliveryCredentialsClearedAsync(b.Id, DeviceState.Revoked);

        // The remaining device keeps its own credentials.
        using var scope = _factory.Services.CreateScope();
        Assert.True(await IdentityApi.Db(scope).SignedPreKeys.AnyAsync(k => k.DeviceId == signerId));
    }

    [Fact]
    public async Task SEC110_DskVeto_ClearsDeliveryKey_UnidentifiedFlag_AndSignedPreKeys()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _a = acct;
        var b = acct.NewPhone();
        var t = acct.NextIssuedAt();
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct,
            acct.SignDsk(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t), a),
            b.Bundle())).StatusCode);
        await SeedDeliveryCredentialsAsync(b.Id);

        var veto = acct.SignDsk(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.VETO)]), a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, veto)).StatusCode);
        await AssertDeliveryCredentialsClearedAsync(b.Id, DeviceState.Vetoed);
        using var scope = _factory.Services.CreateScope();
        Assert.True(await IdentityApi.Db(scope).SignedPreKeys.AnyAsync(k => k.DeviceId == a.Id));
    }
}
