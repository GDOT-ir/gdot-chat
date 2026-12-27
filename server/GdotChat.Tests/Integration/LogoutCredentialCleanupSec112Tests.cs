using System.Net;
using System.Security.Cryptography;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-112: POST /v1/auth/logout clears the logged-out device's sealed-sender delivery credentials
/// and prekeys (parity with revoke/veto, SEC-110) and leaves sibling devices untouched.
/// Every test registers its own fresh accounts.
/// </summary>
[Collection("Integration")]
public sealed class LogoutCredentialCleanupSec112Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public LogoutCredentialCleanupSec112Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private sealed record CredentialSnapshot(byte[]? Hash, bool AllowAnyone, int OneTime, int Kyber, int Signed);

    private async Task SeedDeliveryCredentialsAsync(Guid deviceId)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        var d = await db.Set<Device>().AsTracking().SingleAsync(x => x.Id == deviceId);
        d.DeliveryAccessKeyHash = RandomNumberGenerator.GetBytes(32);
        d.AllowUnidentifiedFromAnyone = true;
        if (!await db.Set<KyberPreKey>().AnyAsync(k => k.DeviceId == deviceId))
        {
            db.Set<KyberPreKey>().Add(new KyberPreKey
            {
                DeviceId = deviceId,
                KeyId = RandomNumberGenerator.GetInt32(1, int.MaxValue),
                PublicKey = RandomNumberGenerator.GetBytes(1568),
                Signature = GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("sec112-kyber", new byte[] { 1 }),
                IsLastResort = true,
                CreatedAt = DateTimeOffset.UtcNow,
            });
        }
        await db.SaveChangesAsync();
    }

    private async Task<CredentialSnapshot> SnapshotAsync(Guid deviceId)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        var d = await db.Set<Device>().AsNoTracking().SingleAsync(x => x.Id == deviceId);
        return new CredentialSnapshot(
            d.DeliveryAccessKeyHash,
            d.AllowUnidentifiedFromAnyone,
            await db.Set<OneTimePreKey>().CountAsync(k => k.DeviceId == deviceId),
            await db.Set<KyberPreKey>().CountAsync(k => k.DeviceId == deviceId),
            await db.Set<SignedPreKey>().CountAsync(k => k.DeviceId == deviceId));
    }

    private static void AssertSeeded(CredentialSnapshot s)
    {
        Assert.NotNull(s.Hash);
        Assert.True(s.AllowAnyone);
        Assert.True(s.OneTime > 0, "fixture should have one-time prekeys");
        Assert.True(s.Kyber > 0, "fixture should have Kyber prekeys");
        Assert.True(s.Signed > 0, "fixture should have signed prekeys");
    }

    [Fact]
    public async Task SEC112_Logout_ClearsDeliveryCredentials_AndAllPreKeys_OfLoggedOutDevice()
    {
        using var anon = _factory.CreateClient();
        var me = await anon.RegisterAsync();
        await SeedDeliveryCredentialsAsync(me.DeviceId);
        AssertSeeded(await SnapshotAsync(me.DeviceId));

        using var client = TestFlows.ClientFor(_factory, me);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsync("/v1/auth/logout", null)).StatusCode);

        var after = await SnapshotAsync(me.DeviceId);
        Assert.Null(after.Hash);
        Assert.False(after.AllowAnyone);
        Assert.Equal(0, after.OneTime);
        Assert.Equal(0, after.Kyber);
        Assert.Equal(0, after.Signed);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        var row = await db.Set<Device>().AsNoTracking().SingleAsync(d => d.Id == me.DeviceId);
        Assert.Equal(DeviceState.LoggedOut, row.State);
    }

    [Fact]
    public async Task SEC112_Logout_LeavesSiblingDeviceCredentials_AndPreKeys_Untouched()
    {
        using var anon = _factory.CreateClient();
        var phone = await anon.RegisterAsync();
        var tablet = await TestFlows.LinkSecondDeviceAsync(_factory, phone);
        Assert.Equal(phone.UserId, tablet.UserId);
        Assert.NotEqual(phone.DeviceId, tablet.DeviceId);
        await SeedDeliveryCredentialsAsync(phone.DeviceId);
        await SeedDeliveryCredentialsAsync(tablet.DeviceId);
        AssertSeeded(await SnapshotAsync(phone.DeviceId));
        var siblingBefore = await SnapshotAsync(tablet.DeviceId);
        AssertSeeded(siblingBefore);

        using var phoneClient = TestFlows.ClientFor(_factory, phone);
        Assert.Equal(HttpStatusCode.NoContent, (await phoneClient.PostAsync("/v1/auth/logout", null)).StatusCode);

        var phoneAfter = await SnapshotAsync(phone.DeviceId);
        Assert.Null(phoneAfter.Hash);
        Assert.False(phoneAfter.AllowAnyone);
        Assert.Equal(0, phoneAfter.OneTime);
        Assert.Equal(0, phoneAfter.Kyber);
        Assert.Equal(0, phoneAfter.Signed);

        var siblingAfter = await SnapshotAsync(tablet.DeviceId);
        Assert.Equal(siblingBefore.Hash, siblingAfter.Hash);
        Assert.True(siblingAfter.AllowAnyone);
        Assert.Equal(siblingBefore.OneTime, siblingAfter.OneTime);
        Assert.Equal(siblingBefore.Kyber, siblingAfter.Kyber);
        Assert.Equal(siblingBefore.Signed, siblingAfter.Signed);

        using var tabletClient = TestFlows.ClientFor(_factory, tablet);
        Assert.Equal(HttpStatusCode.OK, (await tabletClient.GetAsync("/v1/devices/me")).StatusCode);
    }
}
