using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Security;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-22: end-to-end integration tests against real PostgreSQL (with append-only triggers on
/// device_lists and kt_* tables) for GDPR account export (GET /v1/accounts/me/export) and
/// permanent account deletion (DELETE /v1/accounts/me).
/// </summary>
[Collection("Integration")]
public sealed class AccountLifecycleSec22Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public AccountLifecycleSec22Tests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    private static string UniqueUsername(string prefix) =>
        $"{prefix}_{Guid.NewGuid():N}"[..24].ToLowerInvariant();

    private async Task<HttpResponseMessage> DeleteWithBodyAsync(HttpClient client, object body)
    {
        using var req = new HttpRequestMessage(HttpMethod.Delete, "/v1/accounts/me")
        {
            Content = JsonContent.Create(body),
        };
        return await client.SendAsync(req);
    }

    private static DeleteAccountRequest DummyDeleteRequest(string confirmUsername) =>
        new(
            confirmUsername,
            Guid.NewGuid(),
            Convert.ToBase64String(new byte[32]),
            Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("del-dummy-1", System.Text.Encoding.UTF8.GetBytes(confirmUsername))),
            Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("del-dummy-2", System.Text.Encoding.UTF8.GetBytes(confirmUsername))));

    private async Task<DeleteAccountRequest> SignedDeleteRequestAsync(AuthResultDto auth, string confirmUsername)
    {
        var (_, phone) = HttpClientExtensions.KitFor(auth.DeviceId);
        using var anon = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(anon, auth.DeviceId);
        var msg = AccountDeleteChallengeMessage.Build(
            Convert.FromBase64String(ch.NonceBase64),
            auth.UserId,
            auth.DeviceId,
            ch.Origin,
            ch.IssuedAtMs);
        return new DeleteAccountRequest(
            confirmUsername,
            ch.ChallengeId,
            ch.NonceBase64,
            Convert.ToBase64String(SignedPreKeySignature.Sign(phone.IdentityPrivate, msg)),
            Convert.ToBase64String(phone.SignP256(msg)));
    }

    [Fact]
    public async Task ExportMe_RequiresFullSessionAuth()
    {
        using var anon = _factory.CreateClient();
        var anonRes = await anon.GetAsync("/v1/accounts/me/export");
        Assert.Equal(HttpStatusCode.Unauthorized, anonRes.StatusCode);

        var user = await anon.RegisterAsync(TestData.CreateRegisterRequest(UniqueUsername("expauth")));
        Assert.NotNull(user.NotifyToken);
        using var notifyClient = _factory.CreateClient();
        notifyClient.SetBearer(user.NotifyToken!);
        var notifyRes = await notifyClient.GetAsync("/v1/accounts/me/export");
        Assert.Equal(HttpStatusCode.Forbidden, notifyRes.StatusCode);
    }

    [Fact]
    public async Task DeleteMe_RequiresFullSessionAuth()
    {
        using var anon = _factory.CreateClient();
        var anonRes = await DeleteWithBodyAsync(anon, DummyDeleteRequest("nobody"));
        Assert.Equal(HttpStatusCode.Unauthorized, anonRes.StatusCode);

        var user = await anon.RegisterAsync(TestData.CreateRegisterRequest(UniqueUsername("delauth")));
        Assert.NotNull(user.NotifyToken);
        using var notifyClient = _factory.CreateClient();
        notifyClient.SetBearer(user.NotifyToken!);
        var notifyRes = await DeleteWithBodyAsync(notifyClient, DummyDeleteRequest("anything"));
        Assert.Equal(HttpStatusCode.Forbidden, notifyRes.StatusCode);
    }

    [Fact]
    public async Task ExportMe_ReturnsCompleteUserMetadata_WithoutSecretsOrOtherUsersData()
    {
        var usernameA = UniqueUsername("expa");
        var usernameB = UniqueUsername("expb");
        using var setup = _factory.CreateClient();
        var authA = await setup.RegisterAsync(TestData.CreateRegisterRequest(usernameA));
        var authB = await setup.RegisterAsync(TestData.CreateRegisterRequest(usernameB));

        const string secretPushToken = "secret-fcm-token-should-never-appear-in-export";
        var deliveryKeyHash = RandomNumberGenerator.GetBytes(32);
        var deliveryKeyHashB64 = Convert.ToBase64String(deliveryKeyHash);

        using var clientA = TestFlows.ClientFor(_factory, authA);
        using var clientB = TestFlows.ClientFor(_factory, authB);

        // Create a shared group and send one envelope to A and one to B.
        var group = await SignedGroup.CreateAsync(clientA, authA, [authB], null);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(clientB, authA, "to-a")).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(clientA, authB, "to-b")).StatusCode);

        Guid histBlobId;
        Guid attIdA;
        Guid attIdB;
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var deviceA = await db.Devices.FirstAsync(d => d.Id == authA.DeviceId);
            deviceA.PushToken = secretPushToken;
            deviceA.PushPlatform = "fcm";
            deviceA.PushTokenUpdatedAt = DateTimeOffset.UtcNow;
            deviceA.DeliveryAccessKeyHash = deliveryKeyHash;
            deviceA.SealedSenderSupported = true;
            deviceA.AllowUnidentifiedFromAnyone = false;

            var now = DateTimeOffset.UtcNow;
            histBlobId = Guid.NewGuid();
            db.HistoryBlobs.Add(new HistoryBlob
            {
                Id = histBlobId,
                UserId = authA.UserId,
                SenderDeviceId = authA.DeviceId,
                RecipientDeviceId = authA.DeviceId,
                SizeBytes = 128,
                ChunkSizeBytes = 128,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddHours(24),
            });

            attIdA = Guid.NewGuid();
            db.Attachments.Add(new Attachment
            {
                Id = attIdA,
                SenderDeviceId = authA.DeviceId,
                RecipientUserId = authB.UserId,
                PlainSizeBytes = 256,
                ChunkSizeBytes = 256,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddHours(24),
            });

            attIdB = Guid.NewGuid();
            db.Attachments.Add(new Attachment
            {
                Id = attIdB,
                SenderDeviceId = authB.DeviceId,
                RecipientUserId = authA.UserId,
                PlainSizeBytes = 512,
                ChunkSizeBytes = 512,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddHours(24),
            });

            await db.SaveChangesAsync();
        }

        var res = await clientA.GetAsync("/v1/accounts/me/export");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("no-store", res.Headers.CacheControl?.ToString());
        Assert.Equal("attachment", res.Content.Headers.ContentDisposition?.DispositionType);
        Assert.Equal("gdot-account-export.json", res.Content.Headers.ContentDisposition?.FileName?.Trim('"'));

        var rawJson = await res.Content.ReadAsStringAsync();
        Assert.DoesNotContain(secretPushToken, rawJson, StringComparison.Ordinal);
        Assert.DoesNotContain(deliveryKeyHashB64, rawJson, StringComparison.Ordinal);
        Assert.DoesNotContain(authA.RefreshToken, rawJson, StringComparison.Ordinal);
        Assert.DoesNotContain(usernameB, rawJson, StringComparison.Ordinal);
        Assert.DoesNotContain(attIdB.ToString("D"), rawJson, StringComparison.Ordinal);

        var dto = await res.Content.ReadFromJsonAsync<AccountExportDto>();
        Assert.NotNull(dto);
        Assert.Equal(2, dto!.SchemaVersion);
        Assert.True(dto.Complete);
        Assert.Contains("end-to-end encryption", dto.E2eeNotice, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(authA.UserId, dto.Account.UserId);
        Assert.Equal(usernameA, dto.Account.Username);
        Assert.True(dto.Account.HasMasterIdentityKey);
        Assert.True(dto.Account.HasUserSigningKey);

        var exportedDevice = Assert.Single(dto.Devices);
        Assert.Equal(authA.DeviceId, exportedDevice.DeviceId);
        Assert.True(exportedDevice.HasPushToken);
        Assert.Equal("fcm", exportedDevice.PushPlatform);
        Assert.True(exportedDevice.HasDeliveryAccessKey);
        Assert.True(exportedDevice.SealedSenderSupported);

        Assert.Single(dto.DeviceLists);
        Assert.Contains(dto.Groups, g => g.GroupId == group.Id && g.Role == "admin");
        Assert.Equal(1, dto.PendingEnvelopesCount);
        Assert.Contains(dto.HistoryBlobs, h => h.BlobId == histBlobId);
        Assert.Contains(dto.Attachments, a => a.AttachmentId == attIdA);
        Assert.DoesNotContain(dto.Attachments, a => a.AttachmentId == attIdB);
    }

    [Fact]
    public async Task DeleteMe_RejectsMissingOrMismatchedConfirmation_WithoutDeletingAnything()
    {
        var username = UniqueUsername("delbad");
        using var setup = _factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        using var client = TestFlows.ClientFor(_factory, auth);

        var emptyRes = await DeleteWithBodyAsync(client, await SignedDeleteRequestAsync(auth, ""));
        Assert.Equal(HttpStatusCode.BadRequest, emptyRes.StatusCode);

        var wrongRes = await DeleteWithBodyAsync(client, await SignedDeleteRequestAsync(auth, username + "_wrong"));
        Assert.Equal(HttpStatusCode.BadRequest, wrongRes.StatusCode);

        // Account and token remain fully intact.
        var profileRes = await client.GetAsync($"/v1/users/{auth.UserId}");
        Assert.Equal(HttpStatusCode.OK, profileRes.StatusCode);
    }

    [Fact]
    public async Task DeleteMe_FullLifecycle_CleansDbAndStorage_RejectsOldTokens_ReservesUsername_PreservesKtAndOtherUser()
    {
        var usernameA = UniqueUsername("dela");
        var usernameB = UniqueUsername("delb");
        using var setup = _factory.CreateClient();
        var authA1 = await setup.RegisterAsync(TestData.CreateRegisterRequest(usernameA));
        var authA2 = await TestFlows.LinkSecondDeviceAsync(_factory, authA1);
        var authB = await setup.RegisterAsync(TestData.CreateRegisterRequest(usernameB));
        var (acctA, _) = HttpClientExtensions.KitFor(authA1.DeviceId);
        var mikAB64 = Convert.ToBase64String(acctA.MikPublic);

        using var clientA1 = TestFlows.ClientFor(_factory, authA1);
        using var clientA2 = TestFlows.ClientFor(_factory, authA2);
        using var clientB = TestFlows.ClientFor(_factory, authB);

        // Shared group created by User A containing User B.
        var group = await SignedGroup.CreateAsync(clientA1, authA1, [authB], null);

        // Incoming envelope to User A and outgoing envelope from User A to User B.
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(clientB, authA1, "incoming-for-a")).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(clientA1, authB, "outgoing-for-b")).StatusCode);

        // Seed history blob + owned attachment + object storage chunks + auth challenge + link session + push token.
        var histBlobId = Guid.NewGuid();
        var attIdA = Guid.NewGuid();
        var challengeId = Guid.NewGuid();
        var linkSessionId = Guid.NewGuid();
        long ktCountBefore;
        long leafIndexA;
        byte[] rootBefore;

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var storage = scope.ServiceProvider.GetRequiredService<IAttachmentStorage>();
            var now = DateTimeOffset.UtcNow;

            var devA = await db.Devices.FirstAsync(d => d.Id == authA1.DeviceId);
            devA.PushToken = "push-token-to-wipe";
            devA.PushPlatform = "fcm";

            db.HistoryBlobs.Add(new HistoryBlob
            {
                Id = histBlobId,
                UserId = authA1.UserId,
                SenderDeviceId = authA1.DeviceId,
                RecipientDeviceId = authA2.DeviceId,
                SizeBytes = 10,
                ChunkSizeBytes = 10,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddHours(24),
            });
            await storage.PutChunkAsync(histBlobId, 0, new MemoryStream(new byte[10]), 10);

            db.Attachments.Add(new Attachment
            {
                Id = attIdA,
                SenderDeviceId = authA1.DeviceId,
                RecipientUserId = authB.UserId,
                PlainSizeBytes = 12,
                ChunkSizeBytes = 12,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddHours(24),
            });
            await storage.PutChunkAsync(attIdA, 0, new MemoryStream(new byte[12]), 12);

            db.AuthChallenges.Add(new AuthChallenge
            {
                Id = challengeId,
                DeviceId = authA1.DeviceId,
                NonceHash = RandomNumberGenerator.GetBytes(32),
                IssuedAt = now,
                ExpiresAt = now.AddMinutes(5),
            });

            db.LinkSessions.Add(new LinkSession
            {
                Id = linkSessionId,
                SecretHash = RandomNumberGenerator.GetBytes(32),
                NewDeviceId = Guid.NewGuid(),
                RegistrationId = 999,
                IdentityKey = RandomNumberGenerator.GetBytes(32),
                DskPublic = RandomNumberGenerator.GetBytes(65),
                HardwareLevel = 1,
                EphemeralPublic = RandomNumberGenerator.GetBytes(32),
                BundleJson = "{}",
                CreatedAt = now,
                ExpiresAt = now.AddMinutes(10),
                CosignUserId = authA1.UserId,
            });

            await db.SaveChangesAsync();

            ktCountBefore = await db.KtLeaves.CountAsync();
            leafIndexA = await db.KtLeaves
                .Where(l => l.UserId == authA1.UserId)
                .OrderBy(l => l.LeafIndex)
                .Select(l => l.LeafIndex)
                .FirstAsync();
            var leaves = await db.KtLeaves.OrderBy(l => l.LeafIndex).Select(l => l.LeafHash).ToListAsync();
            rootBefore = MerkleTree.Root(leaves);
        }

        // Delete User A using leading '@' and uppercase to verify normalization.
        var deleteRes = await DeleteWithBodyAsync(clientA1, await SignedDeleteRequestAsync(authA1, "@" + usernameA.ToUpperInvariant()));
        Assert.Equal(HttpStatusCode.OK, deleteRes.StatusCode);
        var deletedPayload = await deleteRes.Content.ReadFromJsonAsync<DeleteAccountResponse>();
        Assert.NotNull(deletedPayload);
        Assert.True(deletedPayload!.Deleted);

        // Verify DB cleanup, tombstone, storage cleanup, KT integrity, and User B isolation.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var storage = scope.ServiceProvider.GetRequiredService<IAttachmentStorage>();

            var userA = await db.Users.AsNoTracking().SingleAsync(u => u.Id == authA1.UserId);
            Assert.True(userA.IsDeleted);
            Assert.NotNull(userA.DeletedAt);
            Assert.Equal(usernameA, userA.Username);
            Assert.Null(userA.MasterIdentityKey);
            Assert.Null(userA.UserSigningKey);
            Assert.Equal(0, userA.CurrentDeviceListVersion);

            Assert.Equal(0, await db.Devices.CountAsync(d => d.UserId == authA1.UserId));
            Assert.Equal(0, await db.SignedPreKeys.CountAsync(k => k.DeviceId == authA1.DeviceId || k.DeviceId == authA2.DeviceId));
            Assert.Equal(0, await db.OneTimePreKeys.CountAsync(k => k.DeviceId == authA1.DeviceId || k.DeviceId == authA2.DeviceId));
            Assert.Equal(0, await db.KyberPreKeys.CountAsync(k => k.DeviceId == authA1.DeviceId || k.DeviceId == authA2.DeviceId));
            Assert.Equal(0, await db.RefreshTokens.CountAsync(t => t.DeviceId == authA1.DeviceId || t.DeviceId == authA2.DeviceId));
            Assert.Equal(0, await db.AuthChallenges.CountAsync(c => c.Id == challengeId));
            Assert.Equal(0, await db.LinkSessions.CountAsync(s => s.Id == linkSessionId));
            Assert.Equal(0, await db.GroupMembers.CountAsync(m => m.UserId == authA1.UserId));
            Assert.Equal(0, await db.HistoryBlobs.CountAsync(h => h.Id == histBlobId));
            Assert.Equal(0, await db.Attachments.CountAsync(a => a.Id == attIdA));
            Assert.Equal(0, await db.MessageEnvelopes.CountAsync(e => e.RecipientDeviceId == authA1.DeviceId || e.RecipientDeviceId == authA2.DeviceId));

            // Object storage chunks deleted.
            Assert.False(await storage.ChunkExistsAsync(histBlobId, 0));
            Assert.False(await storage.ChunkExistsAsync(attIdA, 0));

            // Outgoing envelope to User B is preserved with SenderDeviceId nulled.
            var envToB = await db.MessageEnvelopes.AsNoTracking().SingleAsync(e => e.RecipientDeviceId == authB.DeviceId);
            Assert.Null(envToB.SenderDeviceId);

            // Key Transparency log is completely intact and Merkle root unchanged.
            var ktCountAfter = await db.KtLeaves.CountAsync();
            Assert.Equal(ktCountBefore, ktCountAfter);
            var leavesAfter = await db.KtLeaves.OrderBy(l => l.LeafIndex).Select(l => l.LeafHash).ToListAsync();
            var rootAfter = MerkleTree.Root(leavesAfter);
            Assert.Equal(rootBefore, rootAfter);

            // User B is completely untouched.
            var userB = await db.Users.AsNoTracking().SingleAsync(u => u.Id == authB.UserId);
            Assert.False(userB.IsDeleted);
            Assert.Equal(1, await db.Devices.CountAsync(d => d.UserId == authB.UserId));
            Assert.Equal(1, await db.GroupMembers.CountAsync(m => m.GroupId == group.Id && m.UserId == authB.UserId));
        }

        // Previously issued access JWTs on BOTH devices are immediately rejected with 401.
        Assert.Equal(HttpStatusCode.Unauthorized, (await clientA1.GetAsync("/v1/accounts/me/export")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await clientA2.GetAsync($"/v1/users/{authB.UserId}")).StatusCode);

        // Previously issued refresh tokens are rejected with 401.
        using var anon = _factory.CreateClient();
        var refreshRes = await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(authA1.RefreshToken));
        Assert.Equal(HttpStatusCode.Unauthorized, refreshRes.StatusCode);

        // Username stays reserved (cannot be hijacked immediately).
        var availRes = await anon.GetFromJsonAsync<UsernameAvailabilityDto>(
            $"/v1/accounts/username-available?username={Uri.EscapeDataString(usernameA)}");
        Assert.NotNull(availRes);
        Assert.False(availRes!.Available);
        Assert.Equal("taken", availRes.Reason);

        var hijackAcct = new KitAccount();
        var (hijackList, hijackPhone) = hijackAcct.Genesis();
        var hijackReq = hijackAcct.CreateRequest(hijackList, hijackPhone) with { Username = usernameA };
        var hijackRes = await IdentityApi.CreateAccountAsync(anon, hijackReq);
        Assert.Equal(HttpStatusCode.Conflict, hijackRes.StatusCode);

        // Recovery, user lookup, search, and device-list fetch reject/exclude deleted account.
        Assert.Equal(
            HttpStatusCode.NotFound,
            (await anon.GetAsync($"/v1/accounts/recovery?mik={Uri.EscapeDataString(mikAB64)}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await clientB.GetAsync($"/v1/users/{authA1.UserId}")).StatusCode);
        var searchResults = await clientB.GetFromJsonAsync<List<UserSummaryDto>>(
            $"/v1/users/search?q={Uri.EscapeDataString(usernameA)}");
        Assert.NotNull(searchResults);
        Assert.DoesNotContain(searchResults!, u => u.Id == authA1.UserId);
        Assert.Equal(HttpStatusCode.NotFound, (await clientB.GetAsync($"/v1/accounts/{authA1.UserId}/device-lists")).StatusCode);

        // KT inclusion proof for the leaf still verifies against the tree head.
        var inclusion = await clientB.GetFromJsonAsync<KtInclusionDto>($"/v1/kt/inclusion?userId={authA1.UserId}&version=1");
        Assert.NotNull(inclusion);
        Assert.Equal(leafIndexA, inclusion!.LeafIndex);

        // User B can still fetch their pending message from the server.
        var pendingB = await clientB.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending");
        Assert.NotNull(pendingB);
        var deliveredToB = Assert.Single(pendingB!);
        Assert.Null(deliveredToB.SenderDeviceId);
        Assert.Null(deliveredToB.SenderUserId);
        Assert.Equal("outgoing-for-b", Encoding.UTF8.GetString(Convert.FromBase64String(deliveredToB.CiphertextBase64)));
    }
}
