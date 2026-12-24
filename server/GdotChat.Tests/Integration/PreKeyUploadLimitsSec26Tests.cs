using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Security;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Hosting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-26: integration tests against real PostgreSQL verifying defense-in-depth hardening of
/// PUT /v1/devices/{deviceId}/prekeys (per-request caps, per-device unconsumed caps, intra-batch
/// deduplication, 1 MiB body limit, per-device rate limit, and [RequireActiveDevice]).
/// </summary>
[Collection("Integration")]
public sealed class PreKeyUploadLimitsSec26Tests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    private readonly GdotChatWebApplicationFactory _factory;

    public PreKeyUploadLimitsSec26Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static KyberPreKeyDto MakeValidKyberPreKey(DeviceKeyMaterial keys, int keyId)
    {
        var pub = new byte[SignedPreKeySignature.Kyber1024PublicKeyLength];
        pub[0] = SignedPreKeySignature.Kyber1024Type;
        RandomNumberGenerator.Fill(pub.AsSpan(1));
        var sig = SignedPreKeySignature.Sign(keys.IdentityPrivateKey, pub);
        return new KyberPreKeyDto(keyId, Convert.ToBase64String(pub), Convert.ToBase64String(sig));
    }

    private async Task<(AuthResultDto Auth, DeviceKeyMaterial Keys, HttpClient Client)> RegisterAuthedAsync(int initialOtks = 0)
    {
        using var anon = _factory.CreateClient();
        var (reg, keys) = TestData.CreateRegisterRequestWithKeys(oneTimePreKeyCount: initialOtks);
        var auth = await anon.RegisterAsync(reg);
        var client = _factory.CreateClient();
        client.SetBearer(auth.AccessToken);
        return (auth, keys, client);
    }

    [Fact]
    public async Task UploadPreKeys_ExceedsPerRequestOtkCap_Returns400_AndInsertsNothing()
    {
        var (auth, keys, client) = await RegisterAuthedAsync(initialOtks: 0);
        using var _ = client;

        var tooManyOtks = Enumerable.Range(1000, DeviceService.MaxOneTimePreKeysPerRequest + 1)
            .Select(keys.CreateOneTimePreKey)
            .ToList();

        var req = new UploadPreKeysRequest(keys.CreateSignedPreKey(2), tooManyOtks);
        var res = await client.PutAsJsonAsync($"/v1/devices/{auth.DeviceId}/prekeys", req);
        var body = await res.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        Assert.Contains("100", body, StringComparison.Ordinal);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(0, await db.Set<OneTimePreKey>().CountAsync(k => k.DeviceId == auth.DeviceId));
        Assert.Equal(0, await db.Set<SignedPreKey>().CountAsync(k => k.DeviceId == auth.DeviceId && k.KeyId == 2));
    }

    [Fact]
    public async Task UploadPreKeys_ExceedsPerRequestKyberCap_Returns400BeforeSignatureVerification()
    {
        var (auth, keys, client) = await RegisterAuthedAsync(initialOtks: 0);
        using var _ = client;

        // Deliberately use invalid signatures/keys: per-request cap must reject before signature verification.
        var badKybers = Enumerable.Range(5000, DeviceService.MaxOneTimeKyberPreKeysPerRequest + 1)
            .Select(id => new KyberPreKeyDto(id, "AAAA", "BBBB"))
            .ToList();

        var req = new UploadPreKeysRequest(
            keys.CreateSignedPreKey(2),
            [],
            OneTimeKyberPreKeys: badKybers);

        var res = await client.PutAsJsonAsync($"/v1/devices/{auth.DeviceId}/prekeys", req);
        var body = await res.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        Assert.Contains("Kyber", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("signature", body, StringComparison.OrdinalIgnoreCase);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(0, await db.Set<KyberPreKey>().CountAsync(k => k.DeviceId == auth.DeviceId));
    }

    [Fact]
    public async Task UploadPreKeys_PerDeviceUnconsumedOtkCap_AllowsUpTo500_Rejects501_AndReplenishesAfterConsumption()
    {
        var (auth, keys, client) = await RegisterAuthedAsync(initialOtks: 0);
        using var _ = client;

        // Fill up to exactly 500 unconsumed OTKs in 5 batches of 100.
        for (var batch = 0; batch < 5; batch++)
        {
            var start = 1000 + batch * 100;
            var otks = Enumerable.Range(start, 100).Select(keys.CreateOneTimePreKey).ToList();
            var res = await client.PutAsJsonAsync(
                $"/v1/devices/{auth.DeviceId}/prekeys",
                new UploadPreKeysRequest(keys.CreateSignedPreKey(1), otks));
            Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        }

        // 501st new OTK must fail with 400.
        var overflow = await client.PutAsJsonAsync(
            $"/v1/devices/{auth.DeviceId}/prekeys",
            new UploadPreKeysRequest(keys.CreateSignedPreKey(1), [keys.CreateOneTimePreKey(9999)]));
        Assert.Equal(HttpStatusCode.BadRequest, overflow.StatusCode);

        // Re-uploading an already existing OTK KeyId (0 net new) must still succeed at 500.
        var idempotent = await client.PutAsJsonAsync(
            $"/v1/devices/{auth.DeviceId}/prekeys",
            new UploadPreKeysRequest(keys.CreateSignedPreKey(1), [keys.CreateOneTimePreKey(1000)]));
        Assert.Equal(HttpStatusCode.NoContent, idempotent.StatusCode);

        // Mark 3 OTKs consumed -> uploading 3 new ones succeeds; a 4th fails.
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var toConsume = await db.Set<OneTimePreKey>()
                .Where(k => k.DeviceId == auth.DeviceId && k.KeyId < 1003)
                .ToListAsync();
            Assert.Equal(3, toConsume.Count);
            foreach (var k in toConsume)
            {
                k.IsConsumed = true;
                k.ConsumedAt = DateTimeOffset.UtcNow;
            }
            await db.SaveChangesAsync();
        }

        var replenish = await client.PutAsJsonAsync(
            $"/v1/devices/{auth.DeviceId}/prekeys",
            new UploadPreKeysRequest(
                keys.CreateSignedPreKey(2),
                [keys.CreateOneTimePreKey(8001), keys.CreateOneTimePreKey(8002), keys.CreateOneTimePreKey(8003)]));
        Assert.Equal(HttpStatusCode.NoContent, replenish.StatusCode);

        var overflowAgain = await client.PutAsJsonAsync(
            $"/v1/devices/{auth.DeviceId}/prekeys",
            new UploadPreKeysRequest(keys.CreateSignedPreKey(2), [keys.CreateOneTimePreKey(8004)]));
        Assert.Equal(HttpStatusCode.BadRequest, overflowAgain.StatusCode);

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.Equal(
                DeviceService.MaxUnconsumedOneTimePreKeysPerDevice,
                await db.Set<OneTimePreKey>().CountAsync(k => k.DeviceId == auth.DeviceId && !k.IsConsumed));
            Assert.Equal(503, await db.Set<OneTimePreKey>().CountAsync(k => k.DeviceId == auth.DeviceId));
        }
    }

    [Fact]
    public async Task UploadPreKeys_PerDeviceUnconsumedKyberCap_AllowsUpTo500_AndAllowsSpkAndLastResortRotation()
    {
        var (auth, keys, client) = await RegisterAuthedAsync(initialOtks: 0);
        using var _ = client;

        // Fill up to exactly 500 unconsumed one-time Kyber pre-keys in 5 batches of 100.
        for (var batch = 0; batch < 5; batch++)
        {
            var start = 2000 + batch * 100;
            var kybers = Enumerable.Range(start, 100)
                .Select(id => MakeValidKyberPreKey(keys, id))
                .ToList();
            var res = await client.PutAsJsonAsync(
                $"/v1/devices/{auth.DeviceId}/prekeys",
                new UploadPreKeysRequest(keys.CreateSignedPreKey(1), [], OneTimeKyberPreKeys: kybers));
            Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        }

        // 501st one-time Kyber pre-key must fail with 400.
        var overflow = await client.PutAsJsonAsync(
            $"/v1/devices/{auth.DeviceId}/prekeys",
            new UploadPreKeysRequest(
                keys.CreateSignedPreKey(2),
                [],
                OneTimeKyberPreKeys: [MakeValidKyberPreKey(keys, 9999)]));
        Assert.Equal(HttpStatusCode.BadRequest, overflow.StatusCode);

        // Rotating SignedPreKey + LastResortKyberPreKey with 0 new one-time keys must still succeed at 500.
        var rotate = await client.PutAsJsonAsync(
            $"/v1/devices/{auth.DeviceId}/prekeys",
            new UploadPreKeysRequest(
                keys.CreateSignedPreKey(3),
                [],
                LastResortKyberPreKey: MakeValidKyberPreKey(keys, 90000)));
        Assert.Equal(HttpStatusCode.NoContent, rotate.StatusCode);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(
            DeviceService.MaxUnconsumedOneTimeKyberPreKeysPerDevice,
            await db.Set<KyberPreKey>().CountAsync(k => k.DeviceId == auth.DeviceId && !k.IsLastResort && !k.IsConsumed));
        Assert.Equal(
            1,
            await db.Set<KyberPreKey>().CountAsync(k => k.DeviceId == auth.DeviceId && k.IsLastResort && k.KeyId == 90000));
        Assert.Equal(
            1,
            await db.Set<SignedPreKey>().CountAsync(k => k.DeviceId == auth.DeviceId && k.KeyId == 3));
    }

    [Fact]
    public async Task UploadPreKeys_IntraBatchDuplicateKeyIds_AreDeduplicatedCleanly()
    {
        var (auth, keys, client) = await RegisterAuthedAsync(initialOtks: 0);
        using var _ = client;

        var firstOtk = keys.CreateOneTimePreKey(42);
        var dupOtk = keys.CreateOneTimePreKey(42);
        var otherOtk = keys.CreateOneTimePreKey(43);

        var firstKyber = MakeValidKyberPreKey(keys, 77);
        var dupKyber = MakeValidKyberPreKey(keys, 77);
        var otherKyber = MakeValidKyberPreKey(keys, 78);

        var req = new UploadPreKeysRequest(
            keys.CreateSignedPreKey(2),
            [firstOtk, dupOtk, otherOtk],
            OneTimeKyberPreKeys: [firstKyber, dupKyber, otherKyber]);

        var res = await client.PutAsJsonAsync($"/v1/devices/{auth.DeviceId}/prekeys", req);
        Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var otks = await db.Set<OneTimePreKey>()
            .Where(k => k.DeviceId == auth.DeviceId)
            .OrderBy(k => k.KeyId)
            .ToListAsync();
        Assert.Equal([42, 43], otks.Select(k => k.KeyId).ToArray());
        Assert.Equal(firstOtk.PublicKeyBase64, Convert.ToBase64String(otks[0].PublicKey));

        var kybers = await db.Set<KyberPreKey>()
            .Where(k => k.DeviceId == auth.DeviceId && !k.IsLastResort)
            .OrderBy(k => k.KeyId)
            .ToListAsync();
        Assert.Equal([77, 78], kybers.Select(k => k.KeyId).ToArray());
        Assert.Equal(firstKyber.PublicKeyBase64, Convert.ToBase64String(kybers[0].PublicKey));
    }

    [Fact]
    public async Task UploadPreKeys_BodyOver1MiB_Returns413_ForDeclaredAndChunkedRequests()
    {
        var (auth, _, client) = await RegisterAuthedAsync(initialOtks: 0);
        using var _ = client;

        var oversizedJson = System.Text.Json.JsonSerializer.Serialize(new { padding = new string('a', DevicesController.MaxPreKeyUploadBodyBytes + 1024) });

        // 1. Declared Content-Length > 1 MiB.
        using (var content = new StringContent(oversizedJson, Encoding.UTF8, "application/json"))
        {
            var res = await client.PutAsync($"/v1/devices/{auth.DeviceId}/prekeys", content);
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, res.StatusCode);
        }

        // 2. Streaming / chunked body without Content-Length > 1 MiB.
        var bytes = Encoding.UTF8.GetBytes(oversizedJson);
        using var streamContent = new PushStreamOnlyContent(bytes);
        var chunkedRes = await client.PutAsync($"/v1/devices/{auth.DeviceId}/prekeys", streamContent);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, chunkedRes.StatusCode);
    }

    [Fact]
    public async Task UploadPreKeys_RateLimitPerDevice_Returns429()
    {
        using var host = _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("RateLimits:PreKeyUploadPermitLimit", "2");
            b.UseSetting("RateLimits:PreKeyUploadWindowSeconds", "3600");
        });

        using var anon = host.CreateClient();
        var (regA, keysA) = TestData.CreateRegisterRequestWithKeys(oneTimePreKeyCount: 0);
        var (regB, keysB) = TestData.CreateRegisterRequestWithKeys(oneTimePreKeyCount: 0);
        var authA = await anon.RegisterAsync(regA);
        var authB = await anon.RegisterAsync(regB);

        using var clientA = host.CreateClient();
        clientA.SetBearer(authA.AccessToken);
        using var clientB = host.CreateClient();
        clientB.SetBearer(authB.AccessToken);

        var bodyA = new UploadPreKeysRequest(keysA.CreateSignedPreKey(1), []);
        var bodyB = new UploadPreKeysRequest(keysB.CreateSignedPreKey(1), []);

        Assert.Equal(HttpStatusCode.NoContent, (await clientA.PutAsJsonAsync($"/v1/devices/{authA.DeviceId}/prekeys", bodyA)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await clientA.PutAsJsonAsync($"/v1/devices/{authA.DeviceId}/prekeys", bodyA)).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await clientA.PutAsJsonAsync($"/v1/devices/{authA.DeviceId}/prekeys", bodyA)).StatusCode);

        // Device B has its own partition bucket and must not be throttled by Device A.
        Assert.Equal(HttpStatusCode.NoContent, (await clientB.PutAsJsonAsync($"/v1/devices/{authB.DeviceId}/prekeys", bodyB)).StatusCode);
    }

    [Fact]
    public async Task UploadPreKeys_RejectsPendingDevice_With403DevicePending()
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

        var spk = pending.Bundle().SignedPreKey;
        var req = new UploadPreKeysRequest(
            new SignedPreKeyDto(spk.KeyId + 1, spk.PublicKeyBase64, spk.SignatureBase64),
            []);

        var res = await pendingClient.PutAsJsonAsync($"/v1/devices/{pendingAuth.DeviceId}/prekeys", req);
        var body = await res.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
        Assert.Contains("DEVICE_PENDING", body, StringComparison.Ordinal);
    }

    private sealed class PushStreamOnlyContent : HttpContent
    {
        private readonly byte[] _bytes;

        public PushStreamOnlyContent(byte[] bytes)
        {
            _bytes = bytes;
            Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
        }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            stream.WriteAsync(_bytes, 0, _bytes.Length);

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
    }
}
