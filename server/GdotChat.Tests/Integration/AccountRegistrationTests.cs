using Microsoft.AspNetCore.Mvc.Testing;
using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Hosting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>Phase 1 step 4: POST v1/accounts. Every test makes its own MIK account and phone.</summary>
[Collection("Integration")]
public sealed class AccountRegistrationTests
{
    /// <summary>Identity flag ON (MIK accounts, challenge login, no passwords).</summary>
    private readonly WebApplicationFactory<Program> _factory;

    public AccountRegistrationTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory.IdentityHost;
    }

    [Fact]
    public async Task ValidV1_CreatesPasswordlessAccount_Device_ListRow_AndKtLeaf()
    {
        using var acct = new KitAccount();
        var (v1, phone) = acct.Genesis();
        using var c = _factory.CreateClient();
        var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v1, phone));
        Assert.Equal(HttpStatusCode.Created, r.StatusCode);
        var body = (await r.Content.ReadFromJsonAsync<CreateAccountResult>())!;
        Assert.Equal(acct.AccountId, body.UserId);
        Assert.Equal(phone.Id, body.DeviceId);
        Assert.Equal(1, body.DeviceListVersion);
        Assert.Equal(Convert.ToBase64String(DeviceListHashing.ListHash(v1.Body)), body.ListHashBase64);

        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        var user = await db.Users.AsNoTracking().SingleAsync(u => u.Id == acct.AccountId);
        Assert.Equal(acct.MikPublic, user.MasterIdentityKey);
        Assert.Equal(acct.UskPublic, user.UserSigningKey);
        Assert.Equal(1, user.CurrentDeviceListVersion);
        var device = await db.Devices.AsNoTracking().SingleAsync(d => d.UserId == acct.AccountId);
        Assert.Equal(phone.Id, device.Id);
        Assert.Equal(DeviceState.Active, device.State);
        Assert.Equal(phone.DskPublic, device.DskPublic);
        Assert.Equal(DeviceHardwareLevel.Tee, device.HardwareLevel);
        Assert.Equal(1, device.AddedInVersion);
        Assert.Equal(3, await db.OneTimePreKeys.CountAsync(k => k.DeviceId == phone.Id));
        var row = await db.DeviceLists.AsNoTracking().SingleAsync(l => l.UserId == acct.AccountId);
        Assert.Equal(1, row.Version);
        Assert.Equal(v1.Body, row.Body);
        Assert.True(await db.KtLeaves.AnyAsync(l => l.UserId == acct.AccountId && l.ListVersion == 1));
    }

    [Fact]
    public async Task WrongMikSignature_400()
    {
        using var acct = new KitAccount();
        var phone = acct.NewPhone();
        using var other = KitAccount.NewEdKey();
        var v1 = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone), 1)]), signingKey: other);
        using var c = _factory.CreateClient();
        var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v1, phone));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.BadSignature, await IdentityApi.ErrorAsync(r));
        await AssertNoAccountAsync(acct.AccountId);
    }

    [Fact]
    public async Task UskCertMismatch_400()
    {
        using var acct = new KitAccount();
        var phone = acct.NewPhone();
        var forged = acct.SignEd(acct.Mik, DeviceListHashing.UskCertMessage(Guid.NewGuid(), acct.UskPublic));
        var v1 = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone), 1)], uskCertSig: forged));
        using var c = _factory.CreateClient();
        var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v1, phone));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.BadCert, await IdentityApi.ErrorAsync(r));
        await AssertNoAccountAsync(acct.AccountId);
    }

    [Fact]
    public async Task DskCertNotByMik_400()
    {
        using var acct = new KitAccount();
        var phone = acct.NewPhone();
        using var attacker = KitAccount.NewEdKey();
        var v1 = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone, attacker), 1)]));
        using var c = _factory.CreateClient();
        var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v1, phone));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.BadCert, await IdentityApi.ErrorAsync(r));
    }

    [Fact]
    public async Task GenesisMustBeV1_MikSigned_SingleRegisteringDevice()
    {
        using var acct = new KitAccount();
        var phone = acct.NewPhone();
        var second = acct.NewPhone();
        using var c = _factory.CreateClient();

        var v2 = acct.SignMik(acct.Body(2, [acct.Entry(phone, acct.MikCert(phone), 1)], prevHash: System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)));
        var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v2, phone));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith(TransitionErrorCodes.GenesisInvalid, await IdentityApi.ErrorAsync(r));

        var two = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone), 1), acct.Entry(second, acct.MikCert(second), 1)]));
        r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(two, phone));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith("BAD_FIRST_DEVICE", await IdentityApi.ErrorAsync(r));
        await AssertNoAccountAsync(acct.AccountId);
    }

    [Fact]
    public async Task StaleIssuedAt_BadSpk_Garbage_Rejected()
    {
        using var acct = new KitAccount();
        var phone = acct.NewPhone();
        using var c = _factory.CreateClient();

        var old = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone), 1)],
            issuedAt: DateTimeOffset.UtcNow.AddHours(-1).ToUnixTimeMilliseconds()));
        var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(old, phone));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith("ISSUED_AT_NOT_FRESH", await IdentityApi.ErrorAsync(r));

        var v1 = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone), 1)]));
        var badSpk = acct.CreateRequest(v1, phone) with { Device = phone.Bundle(badSpk: true) };
        r = await IdentityApi.CreateAccountAsync(c, badSpk);
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);

        r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v1, phone) with { SignedDeviceListBase64 = "AQID" });
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        await AssertNoAccountAsync(acct.AccountId);
    }

    [Fact]
    public async Task DuplicateAccountUsernameOrDevice_409()
    {
        var (acct, phone) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        using var c = _factory.CreateClient();
        var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(acct.Current!, phone));
        Assert.Equal(HttpStatusCode.Conflict, r.StatusCode);

        var taken = (await _factory.Services.CreateScope().ServiceProvider.GetRequiredService<GdotChat.Infrastructure.Persistence.AppDbContext>()
            .Users.AsNoTracking().SingleAsync(u => u.Id == acct.AccountId)).Username;
        using var other = new KitAccount();
        var (v1, p2) = other.Genesis();
        r = await IdentityApi.CreateAccountAsync(c, other.CreateRequest(v1, p2, taken));
        Assert.Equal(HttpStatusCode.Conflict, r.StatusCode);
    }

    private async Task AssertNoAccountAsync(Guid id)
    {
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        Assert.False(await db.Users.AnyAsync(u => u.Id == id));
        Assert.False(await db.DeviceLists.AnyAsync(l => l.UserId == id));
        Assert.False(await db.KtLeaves.AnyAsync(l => l.UserId == id));
    }
}
