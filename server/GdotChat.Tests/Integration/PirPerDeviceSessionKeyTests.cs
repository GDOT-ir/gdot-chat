using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

public sealed partial class PirAndProfilePhotoSecurityGuardTests
{
    private sealed class ContentSidecar(RecordingPirSidecar inner) : IPirSidecarClient
    {
        public Dictionary<string, byte[]> Keys { get; } = new();
        public Task<PirSidecarMeta> GetMetaAsync(CancellationToken ct = default) => inner.GetMetaAsync(ct);
        public Task PutSlotAsync(int slotIndex, ReadOnlyMemory<byte> encryptedSlot32, CancellationToken ct = default) => inner.PutSlotAsync(slotIndex, encryptedSlot32, ct);
        public Task DeleteSlotAsync(int slotIndex, CancellationToken ct = default) => inner.DeleteSlotAsync(slotIndex, ct);
        public async Task RegisterSessionKeyAsync(string sessionId, ReadOnlyMemory<byte> yBodyBytes, CancellationToken ct = default)
        {
            lock (Keys) Keys[sessionId] = yBodyBytes.ToArray();
            await inner.RegisterSessionKeyAsync(sessionId, yBodyBytes, ct);
        }
        public async Task EvictSessionKeyAsync(string sessionId, CancellationToken ct = default)
        {
            lock (Keys) Keys.Remove(sessionId);
            await inner.EvictSessionKeyAsync(sessionId, ct);
        }
        public Task<byte[]> QueryRegisteredAsync(string sessionId, ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default)
        {
            lock (Keys)
            {
                if (!Keys.TryGetValue(sessionId, out var key)) throw new PirSessionKeyMissingException("missing");
                return Task.FromResult(key.ToArray());
            }
        }
        public Task<byte[]> QueryAsync(ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default) => inner.QueryAsync(queryBytes, ct);
        public Task<byte[]> GetBoardAsync(CancellationToken ct = default) => inner.GetBoardAsync(ct);
    }

    [Fact]
    public async Task PerDeviceSessionKeys_SameUserDevicesAreIndependent_AndAccountDeletionEvictsAll()
    {
        var recording = new RecordingPirSidecar();
        var sidecar = new ContentSidecar(recording);
        using var host = _factory.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            Microsoft.Extensions.DependencyInjection.Extensions.ServiceCollectionDescriptorExtensions.RemoveAll<IPirSidecarClient>(services);
            services.AddSingleton<IPirSidecarClient>(sidecar);
        }));
        using var setup = host.CreateClient();
        var username = $"pirdev_{Guid.NewGuid():N}"[..20].ToLowerInvariant();
        var user = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var other = await setup.RegisterAsync();

        var secondDeviceId = Guid.NewGuid();
        var thirdDeviceId = Guid.NewGuid();
        string secondToken, thirdToken;
        using (var scope = host.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var dbUser = await db.Set<User>().SingleAsync(u => u.Id == user.UserId);
            var now = DateTimeOffset.UtcNow;
            var second = new Device
            {
                Id = secondDeviceId, UserId = user.UserId, Name = "second-test-device",
                RegistrationId = 2, IdentityKeyPublic = RandomNumberGenerator.GetBytes(32),
                CreatedAt = now, LastSeenAt = now, State = DeviceState.Active,
            };
            var third = new Device
            {
                Id = thirdDeviceId, UserId = user.UserId, Name = "third-test-device",
                RegistrationId = 3, IdentityKeyPublic = RandomNumberGenerator.GetBytes(32),
                CreatedAt = now, LastSeenAt = now, State = DeviceState.Active,
            };
            db.Devices.AddRange(second, third);
            await db.SaveChangesAsync();
            var jwt = scope.ServiceProvider.GetRequiredService<IJwtTokenService>();
            secondToken = jwt.CreateAccessToken(dbUser, second);
            thirdToken = jwt.CreateAccessToken(dbUser, third);
        }

        using var first = Authed(host, user);
        using var secondClient = host.CreateClient();
        secondClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", secondToken);
        using var thirdClient = host.CreateClient();
        thirdClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", thirdToken);
        using var otherClient = Authed(host, other);

        var firstKey = RandomNumberGenerator.GetBytes(64);
        var secondKey = RandomNumberGenerator.GetBytes(64);
        var thirdKey = RandomNumberGenerator.GetBytes(64);
        var otherKey = RandomNumberGenerator.GetBytes(64);

        static async Task RegisterKey(HttpClient client, byte[] key)
        {
            using var res = await client.PutAsync("/v1/status/session-key", Bin(key));
            Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        }
        static async Task AssertQuery(HttpClient client, byte[]? expected)
        {
            using var res = await client.PostAsync("/v1/status/query", Bin(new byte[16]));
            if (expected is null)
            {
                Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
                return;
            }
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            Assert.Equal(expected, await res.Content.ReadAsByteArrayAsync());
        }

        await RegisterKey(first, firstKey);
        await RegisterKey(secondClient, secondKey);
        await RegisterKey(thirdClient, thirdKey);
        await RegisterKey(otherClient, otherKey);

        await AssertQuery(first, firstKey);
        await AssertQuery(secondClient, secondKey);
        await AssertQuery(thirdClient, thirdKey);
        foreach (var id in new[] { user.DeviceId, secondDeviceId, thirdDeviceId })
            Assert.True(sidecar.Keys.ContainsKey($"{user.UserId:N}:{id}"));
        Assert.False(sidecar.Keys.ContainsKey($"{user.UserId:N}:default"));

        using (var del = await first.DeleteAsync("/v1/status/session-key"))
            Assert.Equal(HttpStatusCode.NoContent, del.StatusCode);
        await AssertQuery(first, null);
        await AssertQuery(secondClient, secondKey);
        await AssertQuery(thirdClient, thirdKey);

        // Re-register the first device so account deletion must evict every device's key.
        await RegisterKey(first, firstKey);
        await AssertQuery(first, firstKey);

        var (_, phone) = HttpClientExtensions.KitFor(user.DeviceId);
        var ch = await ChallengeKit.ChallengeAsync(setup, user.DeviceId);
        var msg = AccountDeleteChallengeMessage.Build(
            Convert.FromBase64String(ch.NonceBase64), user.UserId, user.DeviceId, ch.Origin, ch.IssuedAtMs);
        var deleteReq = new DeleteAccountRequest(
            username, ch.ChallengeId, ch.NonceBase64,
            Convert.ToBase64String(SignedPreKeySignature.Sign(phone.IdentityPrivate, msg)),
            Convert.ToBase64String(phone.SignP256(msg)));
        using (var req = new HttpRequestMessage(HttpMethod.Delete, "/v1/accounts/me") { Content = JsonContent.Create(deleteReq) })
        using (var res = await first.SendAsync(req))
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        foreach (var id in new[] { user.DeviceId, secondDeviceId, thirdDeviceId })
        {
            var keyId = $"{user.UserId:N}:{id}";
            Assert.False(sidecar.Keys.ContainsKey(keyId));
            Assert.Contains(keyId, recording.EvictedSessions);
        }
        Assert.DoesNotContain(sidecar.Keys.Keys, k => k.StartsWith($"{user.UserId:N}:", StringComparison.Ordinal));
        await AssertQuery(otherClient, otherKey);
    }
}

