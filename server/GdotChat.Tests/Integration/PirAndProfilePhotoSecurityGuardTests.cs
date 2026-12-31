using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Security;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Security-guard follow-up for the PIR status and profile-photo endpoints:
/// S2S PIR routes reject unsigned requests, cross-user isolation for profile photos / PIR slots /
/// session keys, and account-deletion cleanup of PIR slot assignments, sidecar slots, session keys
/// and profile-photo blobs. Every test registers its own random users.
/// </summary>
[Collection("Integration")]
public sealed partial class PirAndProfilePhotoSecurityGuardTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public PirAndProfilePhotoSecurityGuardTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    internal sealed class RecordingPirSidecar : IPirSidecarClient
    {
        public Dictionary<int, byte[]> Slots { get; } = new();
        public HashSet<string> Sessions { get; } = new();
        public List<int> DeletedSlots { get; } = new();
        public List<string> EvictedSessions { get; } = new();

        public Task<PirSidecarMeta> GetMetaAsync(CancellationToken ct = default) =>
            Task.FromResult(new PirSidecarMeta("board", 2048, Slots.Count, 64, 2048, 2048 * 32, 1, 1, 10000));

        public Task PutSlotAsync(int slotIndex, ReadOnlyMemory<byte> encryptedSlot32, CancellationToken ct = default)
        {
            lock (Slots) Slots[slotIndex] = encryptedSlot32.ToArray();
            return Task.CompletedTask;
        }

        public Task DeleteSlotAsync(int slotIndex, CancellationToken ct = default)
        {
            lock (Slots)
            {
                Slots.Remove(slotIndex);
                DeletedSlots.Add(slotIndex);
            }
            return Task.CompletedTask;
        }

        public Task RegisterSessionKeyAsync(string sessionId, ReadOnlyMemory<byte> yBodyBytes, CancellationToken ct = default)
        {
            lock (Sessions) Sessions.Add(sessionId);
            return Task.CompletedTask;
        }

        public Task EvictSessionKeyAsync(string sessionId, CancellationToken ct = default)
        {
            lock (Sessions)
            {
                Sessions.Remove(sessionId);
                EvictedSessions.Add(sessionId);
            }
            return Task.CompletedTask;
        }

        public Task<byte[]> QueryRegisteredAsync(string sessionId, ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default)
        {
            lock (Sessions)
            {
                if (!Sessions.Contains(sessionId)) throw new PirSessionKeyMissingException("missing");
            }
            return Task.FromResult(new byte[64]);
        }

        public Task<byte[]> QueryAsync(ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default) =>
            Task.FromResult(new byte[64]);

        public Task<byte[]> GetBoardAsync(CancellationToken ct = default) =>
            Task.FromResult(new byte[2048 * 32]);
    }

    private static WebApplicationFactory<Program> WithSidecar(GdotChatWebApplicationFactory factory, RecordingPirSidecar sidecar, bool federation) =>
        factory.WithWebHostBuilder(builder =>
        {
            if (federation)
            {
                builder.UseSetting("Federation:Enabled", "true");
                builder.UseSetting("Federation:ServerDomain", "server-a.example");
                builder.UseSetting("Federation:SigningPrivateKeyBase64", Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
            }
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IPirSidecarClient>();
                services.AddSingleton<IPirSidecarClient>(sidecar);
            });
        });

    private static HttpClient Authed(WebApplicationFactory<Program> host, AuthResultDto auth)
    {
        var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", auth.AccessToken);
        return client;
    }

    private static ByteArrayContent Bin(byte[] bytes)
    {
        var c = new ByteArrayContent(bytes);
        c.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        return c;
    }

    private static async Task<int> MetaSlotAsync(HttpClient client)
    {
        using var res = await client.GetAsync("/v1/status/meta");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("mySlotIndex").GetInt32();
    }

    private static HttpRequestMessage Signed(Ed25519FederationSigner signer, HttpMethod method, string path, string? json)
    {
        var body = json is null ? Array.Empty<byte>() : Encoding.UTF8.GetBytes(json);
        var signed = S2SRequestSigner.Sign(signer, method.Method, path, body, "peer-b.example", "server-a.example");
        var req = new HttpRequestMessage(method, path);
        req.Headers.Add(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.Add(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.Add(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.Add(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.Add(S2SHeaders.Signature, signed.SignatureBase64);
        if (json is not null) req.Content = new StringContent(json, Encoding.UTF8, "application/json");
        return req;
    }

    [Fact]
    public async Task PirFederation_ProxyAndS2S_RejectUnauthenticatedAndUnsignedRequests()
    {
        var sidecar = new RecordingPirSidecar();
        using var peer = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var host = _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", "server-a.example");
            builder.UseSetting("Federation:SigningPrivateKeyBase64", Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
            builder.UseSetting("Federation:Peers:0:Domain", "peer-b.example");
            builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5998");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(peer.PublicKey));
            builder.UseSetting("Federation:Peers:0:Enabled", "true");
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IPirSidecarClient>();
                services.AddSingleton<IPirSidecarClient>(sidecar);
            });
        });

        using var anon = host.CreateClient();
        var queryJson = JsonSerializer.Serialize(new { queryBase64 = Convert.ToBase64String(new byte[16]) });

        // S2S PIR routes: no signature headers -> rejected by S2SAuthFilter.
        using var unsignedMeta = await anon.GetAsync("/v1/s2s/status/meta");
        Assert.Equal(HttpStatusCode.Unauthorized, unsignedMeta.StatusCode);
        using var unsignedQuery = await anon.PostAsync("/v1/s2s/status/query", new StringContent(queryJson, Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.Unauthorized, unsignedQuery.StatusCode);

        // Tampered signature -> rejected.
        using (var tampered = Signed(peer, HttpMethod.Get, "/v1/s2s/status/meta", null))
        {
            tampered.Headers.Remove(S2SHeaders.Signature);
            using var impostor = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
            var forged = S2SRequestSigner.Sign(impostor, "GET", "/v1/s2s/status/meta", Array.Empty<byte>(), "peer-b.example", "server-a.example");
            tampered.Headers.Add(S2SHeaders.Signature, forged.SignatureBase64);
            using var tamperedRes = await anon.SendAsync(tampered);
            Assert.Equal(HttpStatusCode.Unauthorized, tamperedRes.StatusCode);
        }

        // A user JWT is not a server signature.
        var user = await anon.RegisterAsync();
        using var userClient = Authed(host, user);
        using var jwtMeta = await userClient.GetAsync("/v1/s2s/status/meta");
        Assert.Equal(HttpStatusCode.Unauthorized, jwtMeta.StatusCode);

        // Properly signed peer requests succeed.
        using (var signedMeta = Signed(peer, HttpMethod.Get, "/v1/s2s/status/meta", null))
        using (var signedMetaRes = await anon.SendAsync(signedMeta))
            Assert.Equal(HttpStatusCode.OK, signedMetaRes.StatusCode);
        using (var signedQuery = Signed(peer, HttpMethod.Post, "/v1/s2s/status/query", queryJson))
        using (var signedQueryRes = await anon.SendAsync(signedQuery))
            Assert.Equal(HttpStatusCode.OK, signedQueryRes.StatusCode);

        // Client-facing federation proxy requires a session token.
        using var proxyMeta = await anon.GetAsync("/v1/federation/status/meta/peer-b.example");
        Assert.Equal(HttpStatusCode.Unauthorized, proxyMeta.StatusCode);
        using var proxyQuery = await anon.PostAsync("/v1/federation/status/query/peer-b.example", new StringContent(queryJson, Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.Unauthorized, proxyQuery.StatusCode);
    }

    [Fact]
    public async Task CrossUser_ProfilePhoto_PirSlot_And_SessionKey_AreIsolatedPerUser()
    {
        var sidecar = new RecordingPirSidecar();
        using var host = WithSidecar(_factory, sidecar, federation: false);
        using var setup = host.CreateClient();
        var a = await setup.RegisterAsync();
        var b = await setup.RegisterAsync();
        using var clientA = Authed(host, a);
        using var clientB = Authed(host, b);
        using var anon = host.CreateClient();

        // --- Profile photo ---
        var blobA = Guid.NewGuid();
        var bytesA = RandomNumberGenerator.GetBytes(256);
        var tokenARaw = RandomNumberGenerator.GetBytes(32);
        var tokenA = Convert.ToBase64String(tokenARaw);
        var tokenAHash = Convert.ToBase64String(SHA256.HashData(tokenARaw));
        using (var putReq = new HttpRequestMessage(HttpMethod.Put, $"/v1/profile-photos/{blobA}") { Content = Bin(bytesA) })
        {
            putReq.Headers.Add(GdotChat.Api.Controllers.ProfilePhotosController.DownloadTokenHashHeader, tokenAHash);
            using var put = await clientA.SendAsync(putReq);
            Assert.Equal(HttpStatusCode.OK, put.StatusCode);
        }

        // B cannot overwrite A's blob id.
        var tokenBHash = Convert.ToBase64String(SHA256.HashData(RandomNumberGenerator.GetBytes(32)));
        using (var putBReq = new HttpRequestMessage(HttpMethod.Put, $"/v1/profile-photos/{blobA}") { Content = Bin(RandomNumberGenerator.GetBytes(128)) })
        {
            putBReq.Headers.Add(GdotChat.Api.Controllers.ProfilePhotosController.DownloadTokenHashHeader, tokenBHash);
            using var putB = await clientB.SendAsync(putBReq);
            Assert.Equal(HttpStatusCode.Conflict, putB.StatusCode);
        }
        // B's delete only removes B's own photo, never A's.
        using (var delB = await clientB.DeleteAsync("/v1/profile-photos"))
            Assert.Equal(HttpStatusCode.NoContent, delB.StatusCode);
        // Anonymous download requires valid capability token; missing/wrong token returns 404.
        using (var anonNoTok = await anon.GetAsync($"/v1/profile-photos/{blobA}/anonymous"))
            Assert.Equal(HttpStatusCode.NotFound, anonNoTok.StatusCode);
        using (var anonGetReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/profile-photos/{blobA}/anonymous"))
        {
            anonGetReq.Headers.Add(GdotChat.Api.Controllers.ProfilePhotosController.DownloadTokenHeader, tokenA);
            using var anonGet = await anon.SendAsync(anonGetReq);
            Assert.Equal(HttpStatusCode.OK, anonGet.StatusCode);
            Assert.Equal(bytesA, await anonGet.Content.ReadAsByteArrayAsync());
        }
        // Old signed-in GET route is removed (405 Method Not Allowed on PUT-only route).
        using (var oldGet = await clientB.GetAsync($"/v1/profile-photos/{blobA}"))
            Assert.Contains(oldGet.StatusCode, new[] { HttpStatusCode.NotFound, HttpStatusCode.MethodNotAllowed, HttpStatusCode.Forbidden });
        using (var anonDel = await anon.DeleteAsync("/v1/profile-photos"))
            Assert.Equal(HttpStatusCode.Unauthorized, anonDel.StatusCode);
        using (var scope = host.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.True(await db.Set<GdotChat.Domain.Entities.ProfilePhoto>().AnyAsync(p => p.Id == blobA && p.UserId == a.UserId));
        }

        // --- PIR slot ---
        var slotA = await MetaSlotAsync(clientA);
        var slotB = await MetaSlotAsync(clientB);
        Assert.NotEqual(slotA, slotB);
        var payloadA = RandomNumberGenerator.GetBytes(32);
        using (var putSlotA = await clientA.PutAsync("/v1/status/slot", Bin(payloadA)))
            Assert.Equal(HttpStatusCode.NoContent, putSlotA.StatusCode);

        // B writes and rotates: only B's own slot is touched.
        using (var putSlotB = await clientB.PutAsync("/v1/status/slot", Bin(RandomNumberGenerator.GetBytes(32))))
            Assert.Equal(HttpStatusCode.NoContent, putSlotB.StatusCode);
        using (var delSlotB = await clientB.DeleteAsync("/v1/status/slot"))
            Assert.Equal(HttpStatusCode.OK, delSlotB.StatusCode);
        Assert.Equal(slotA, await MetaSlotAsync(clientA));
        Assert.Equal(payloadA, sidecar.Slots[slotA]);
        Assert.DoesNotContain(slotA, sidecar.DeletedSlots);
        using (var scope = host.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.PirSlotAssignments.AsNoTracking().SingleAsync(x => x.UserId == a.UserId);
            Assert.Equal(slotA, row.SlotIndex);
        }

        // --- Session key ---
        using (var keyA = await clientA.PutAsync("/v1/status/session-key", Bin(RandomNumberGenerator.GetBytes(64))))
            Assert.Equal(HttpStatusCode.NoContent, keyA.StatusCode);
        using (var keyB = await clientB.PutAsync("/v1/status/session-key", Bin(RandomNumberGenerator.GetBytes(64))))
            Assert.Equal(HttpStatusCode.NoContent, keyB.StatusCode);
        using (var delKeyB = await clientB.DeleteAsync("/v1/status/session-key"))
            Assert.Equal(HttpStatusCode.NoContent, delKeyB.StatusCode);
        Assert.DoesNotContain(sidecar.EvictedSessions, s => s.StartsWith($"{a.UserId:N}:", StringComparison.Ordinal));
        using (var queryA = await clientA.PostAsync("/v1/status/query", Bin(new byte[16])))
            Assert.Equal(HttpStatusCode.OK, queryA.StatusCode);
        using (var queryB = await clientB.PostAsync("/v1/status/query", Bin(new byte[16])))
            Assert.Equal(HttpStatusCode.NotFound, queryB.StatusCode);

        // Anonymous callers cannot touch any of these.
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PutAsync("/v1/status/slot", Bin(new byte[32]))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.DeleteAsync("/v1/status/slot")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.DeleteAsync("/v1/status/session-key")).StatusCode);
    }

    [Fact]
    public async Task DeleteMe_RemovesPirSlotAssignment_FreesSlot_EvictsSessionKeys_AndDeletesProfilePhotoBlob()
    {
        var sidecar = new RecordingPirSidecar();
        using var host = WithSidecar(_factory, sidecar, federation: false);
        using var setup = host.CreateClient();
        var username = $"pirdel_{Guid.NewGuid():N}"[..20].ToLowerInvariant();
        var a = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var b = await setup.RegisterAsync();
        using var clientA = Authed(host, a);
        using var clientB = Authed(host, b);

        var slotA = await MetaSlotAsync(clientA);
        var slotB = await MetaSlotAsync(clientB);
        using (var put = await clientA.PutAsync("/v1/status/slot", Bin(RandomNumberGenerator.GetBytes(32))))
            Assert.Equal(HttpStatusCode.NoContent, put.StatusCode);
        using (var key = await clientA.PutAsync("/v1/status/session-key", Bin(RandomNumberGenerator.GetBytes(64))))
            Assert.Equal(HttpStatusCode.NoContent, key.StatusCode);
        var blobA = Guid.NewGuid();
        var tokenARaw2 = RandomNumberGenerator.GetBytes(32);
        var tokenA2 = Convert.ToBase64String(tokenARaw2);
        var tokenAHash2 = Convert.ToBase64String(SHA256.HashData(tokenARaw2));
        using (var putReq = new HttpRequestMessage(HttpMethod.Put, $"/v1/profile-photos/{blobA}") { Content = Bin(RandomNumberGenerator.GetBytes(256)) })
        {
            putReq.Headers.Add(GdotChat.Api.Controllers.ProfilePhotosController.DownloadTokenHashHeader, tokenAHash2);
            using var put = await clientA.SendAsync(putReq);
            Assert.Equal(HttpStatusCode.OK, put.StatusCode);
        }

        var (_, phone) = HttpClientExtensions.KitFor(a.DeviceId);
        var ch = await ChallengeKit.ChallengeAsync(setup, a.DeviceId);
        var msg = AccountDeleteChallengeMessage.Build(
            Convert.FromBase64String(ch.NonceBase64), a.UserId, a.DeviceId, ch.Origin, ch.IssuedAtMs);
        var deleteReq = new DeleteAccountRequest(
            username,
            ch.ChallengeId,
            ch.NonceBase64,
            Convert.ToBase64String(SignedPreKeySignature.Sign(phone.IdentityPrivate, msg)),
            Convert.ToBase64String(phone.SignP256(msg)));
        using (var req = new HttpRequestMessage(HttpMethod.Delete, "/v1/accounts/me") { Content = JsonContent.Create(deleteReq) })
        using (var res = await clientA.SendAsync(req))
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        using (var scope = host.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(await db.PirSlotAssignments.AnyAsync(x => x.UserId == a.UserId));
            Assert.True(await db.PirSlotAssignments.AnyAsync(x => x.UserId == b.UserId && x.SlotIndex == slotB));
            Assert.False(await db.Set<GdotChat.Domain.Entities.ProfilePhoto>().AnyAsync(p => p.UserId == a.UserId));
        }

        // Sidecar slot wiped and session keys evicted.
        Assert.Contains(slotA, sidecar.DeletedSlots);
        Assert.False(sidecar.Slots.ContainsKey(slotA));
        Assert.DoesNotContain(sidecar.Sessions, s => s.StartsWith($"{a.UserId:N}:", StringComparison.Ordinal));

        // Profile photo blob removed from object storage.
        var storage = host.Services.GetRequiredService<IProfilePhotoStorage>();
        Assert.Null(await storage.GetSizeAsync(blobA));
        using (var getAnonReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/profile-photos/{blobA}/anonymous"))
        {
            getAnonReq.Headers.Add(GdotChat.Api.Controllers.ProfilePhotosController.DownloadTokenHeader, tokenA2);
            using var getAnon = await host.CreateClient().SendAsync(getAnonReq);
            Assert.Equal(HttpStatusCode.NotFound, getAnon.StatusCode);
        }

        // Slot is free: it is no longer owned by anyone, and B keeps its own slot.
        var registry = host.Services.GetRequiredService<IPirSlotRegistry>();
        Assert.False(await registry.IsCurrentSlotAsync(a.UserId, slotA));
        Assert.Equal(slotB, await MetaSlotAsync(clientB));
    }
}

