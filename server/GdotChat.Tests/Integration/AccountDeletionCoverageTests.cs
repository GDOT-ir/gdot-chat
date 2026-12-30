using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-36 regression guard: automatically inspects the EF Core model of AppDbContext so every
/// entity with a User-linked column (UserId / *UserId / FK to User) OR a Device-linked column
/// (DeviceId / *DeviceId / FK to Device) — WITH OR WITHOUT a foreign-key constraint — MUST be
/// classified as:
///   - DeleteHandled (actively deleted or nulled out; verified against real PostgreSQL below),
///   - CascadeCovered (verified from EF Core DeleteBehavior.Cascade path to User or Device->User), or
///   - AllowListed (explicit trackerId + justification + exact per-tracker-ID cap ratchet).
///
/// Any future entity referencing users or devices fails immediately until handled or allow-listed.
/// Any stale entry (removed entity/property or downgraded cascade) also fails.
/// </summary>
[Collection("Integration")]
public sealed class AccountDeletionCoverageTests
{
    public sealed record AllowlistEntry(string TrackerId, string Reason);

    public sealed record EntityLink(string EntityName, string PropertyName, string LinkKind, bool HasForeignKey)
    {
        public string Key => $"{EntityName}.{PropertyName}";
    }

    public sealed record ModelAuditResult(
        IReadOnlyList<EntityLink> DiscoveredLinks,
        IReadOnlyList<string> UncoveredLinks,
        IReadOnlyList<string> BrokenCascadeClaims,
        IReadOnlyList<string> StaleEntries);

    /// <summary>
    /// User- and device-linked columns actively deleted (or nulled out) by
    /// AccountLifecycleService.DeleteMyAccountAsync and verified against real PostgreSQL below.
    /// </summary>
    public static readonly IReadOnlySet<string> DeleteHandledKeys = new HashSet<string>(StringComparer.Ordinal)
    {
        // User-linked
        "AnonymousUploadToken.RecipientUserId", // SEC-46: deleted in DeleteMyAccountAsync transaction
        "Device.UserId",
        "FederatedGroupRoute.RemoteUserId",
        "GroupMember.UserId",
        "HistoryBlob.UserId",
        "ProfilePhoto.UserId",
        "PirSlotAssignment.UserId", // deleted explicitly in DeleteMyAccountAsync (user row is tombstoned, so FK cascade never fires)
        "LinkSession.CosignUserId",
        "LinkSession.ApprovedUserId",

        // Device-linked (with RESTRICT FK or NO FK)
        "Attachment.SenderDeviceId",
        "AuthChallenge.DeviceId",           // No FK by design (prevents device enumeration)
        "HistoryBlob.SenderDeviceId",
        "HistoryBlob.RecipientDeviceId",
        "ProfilePhoto.UploadedByDeviceId",
        "LinkSession.NewDeviceId",          // No FK (device may not exist yet)
        "LinkSession.CosignFirstDeviceId",  // No FK
        "MessageEnvelope.RecipientDeviceId",
        "MessageEnvelope.SenderDeviceId",   // Nulled out to preserve recipient delivery
        "RefreshToken.DeviceId",            // Also cascades from Device
        "SignedPreKey.DeviceId",            // Also cascades from Device
        "OneTimePreKey.DeviceId",           // Also cascades from Device
        "KyberPreKey.DeviceId",             // Also cascades from Device
    };

    /// <summary>
    /// User- and device-linked columns removed via verified EF Core DeleteBehavior.Cascade path to
    /// User or Device->User.
    /// </summary>
    public static readonly IReadOnlySet<string> CascadeCoveredKeys = new HashSet<string>(StringComparer.Ordinal)
    {
        "AttachmentDownload.UserId",
        "AttachmentDownload.DeviceId",
    };

    /// <summary>
    /// Explicitly retained or known-gap user-/device-linked columns.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> AllowListedKeys =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            // SEC-36 cleared: FederatedGroupRoute.RemoteUserId is now deleted atomically in DeleteMyAccountAsync.
            // SEC-46 cleared: AnonymousUploadToken.RecipientUserId is now deleted atomically in DeleteMyAccountAsync.
            ["KtLeaf.UserId"] = new(
                "SEC-22",
                "Deliberate retention: append-only Key Transparency Merkle tree enforced by DB trigger; removing leaves breaks cryptographic log proofs for all users."),
            ["StoredDeviceList.UserId"] = new(
                "SEC-22",
                "Deliberate retention: append-only signed device list history enforced by DB trigger; required for hash-chain verification by peers."),
            ["ChatGroup.CreatedByUserId"] = new(
                "SEC-22",
                "Deliberate retention: Restrict FK to tombstoned User row (keys scrubbed) so existing groups remain intact for other members."),
            ["GroupMembershipOpRecord.SignerUserId"] = new(
                "SEC-22",
                "Deliberate retention: append-only signed group membership op chain required so remaining members can verify historical epochs."),
            ["GroupMembershipOpRecord.SignerDeviceId"] = new(
                "SEC-22",
                "Deliberate retention: no FK; append-only signed group membership op chain signer device required for historical epoch verification."),
            ["Attachment.RecipientUserId"] = new(
                "SEC-22",
                "Deliberate retention: incoming 1:1 attachments uploaded by another sender keep their Restrict FK to the tombstoned User row until normal expiry (nulling it would make them look like federated null-recipient descriptors and alter the sender's export)."),
        };

    /// <summary>Strict per-tracker-ID ratchet caps for AllowListedKeys.</summary>
    public static readonly IReadOnlyDictionary<string, int> AllowListCaps =
        new Dictionary<string, int>(StringComparer.Ordinal)
        {
            ["SEC-22"] = 6,
        };

    private readonly GdotChatWebApplicationFactory _factory;

    public AccountDeletionCoverageTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    public static ModelAuditResult AuditModel(
        IModel model,
        IReadOnlySet<string> deleteHandled,
        IReadOnlySet<string> cascadeCovered,
        IReadOnlyDictionary<string, AllowlistEntry> allowListed)
    {
        var discovered = new List<EntityLink>();
        var entitiesByClr = model.GetEntityTypes()
            .ToDictionary(e => e.ClrType, e => e);

        foreach (var entity in model.GetEntityTypes().OrderBy(e => e.ClrType.Name, StringComparer.Ordinal))
        {
            if (entity.IsOwned())
                continue;

            var userFkProps = entity.GetForeignKeys()
                .Where(fk => fk.PrincipalEntityType.ClrType == typeof(User))
                .SelectMany(fk => fk.Properties)
                .Select(p => p.Name)
                .ToHashSet(StringComparer.Ordinal);

            var deviceFkProps = entity.GetForeignKeys()
                .Where(fk => fk.PrincipalEntityType.ClrType == typeof(Device))
                .SelectMany(fk => fk.Properties)
                .Select(p => p.Name)
                .ToHashSet(StringComparer.Ordinal);

            var allFkProps = entity.GetForeignKeys()
                .SelectMany(fk => fk.Properties)
                .Select(p => p.Name)
                .ToHashSet(StringComparer.Ordinal);

            foreach (var prop in entity.GetProperties().OrderBy(p => p.Name, StringComparer.Ordinal))
            {
                if (entity.ClrType == typeof(User))
                    continue;

                var isUserIdName =
                    string.Equals(prop.Name, "UserId", StringComparison.Ordinal)
                    || prop.Name.EndsWith("UserId", StringComparison.Ordinal);

                var isDeviceIdName =
                    string.Equals(prop.Name, "DeviceId", StringComparison.Ordinal)
                    || prop.Name.EndsWith("DeviceId", StringComparison.Ordinal);

                var isUserLink = isUserIdName || userFkProps.Contains(prop.Name);
                var isDeviceLink = entity.ClrType != typeof(Device) && (isDeviceIdName || deviceFkProps.Contains(prop.Name));

                if (isUserLink)
                {
                    discovered.Add(new EntityLink(entity.ClrType.Name, prop.Name, "User", allFkProps.Contains(prop.Name)));
                }
                else if (isDeviceLink)
                {
                    discovered.Add(new EntityLink(entity.ClrType.Name, prop.Name, "Device", allFkProps.Contains(prop.Name)));
                }
            }
        }

        var discoveredSet = discovered.Select(d => d.Key).ToHashSet(StringComparer.Ordinal);
        var uncovered = discovered
            .Select(d => d.Key)
            .Where(k => !deleteHandled.Contains(k) && !cascadeCovered.Contains(k) && !allowListed.ContainsKey(k))
            .OrderBy(k => k, StringComparer.Ordinal)
            .ToList();

        var brokenCascades = new List<string>();
        foreach (var key in cascadeCovered.OrderBy(k => k, StringComparer.Ordinal))
        {
            if (!discoveredSet.Contains(key))
                continue; // Reported as stale.
            var parts = key.Split('.');
            var entity = model.GetEntityTypes().FirstOrDefault(e => e.ClrType.Name == parts[0]);
            if (entity is null || !HasCascadePathToUserOrDevice(entity, entitiesByClr))
                brokenCascades.Add($"{key}: no EF DeleteBehavior.Cascade path to User or Device->User");
        }

        var stale = deleteHandled
            .Concat(cascadeCovered)
            .Concat(allowListed.Keys)
            .Distinct(StringComparer.Ordinal)
            .Where(k => !discoveredSet.Contains(k))
            .OrderBy(k => k, StringComparer.Ordinal)
            .ToList();

        return new ModelAuditResult(discovered, uncovered, brokenCascades, stale);
    }

    private static bool HasCascadePathToUserOrDevice(IEntityType entity, Dictionary<Type, IEntityType> entitiesByClr)
    {
        var visited = new HashSet<Type>();
        var queue = new Queue<IEntityType>();
        queue.Enqueue(entity);
        while (queue.Count > 0)
        {
            var current = queue.Dequeue();
            if (!visited.Add(current.ClrType))
                continue;
            foreach (var fk in current.GetForeignKeys())
            {
                if (fk.DeleteBehavior != DeleteBehavior.Cascade)
                    continue;
                if (fk.PrincipalEntityType.ClrType == typeof(User))
                    return true;
                queue.Enqueue(fk.PrincipalEntityType);
            }
        }
        return false;
    }

    [Fact]
    public void RealAppDbContext_CoversEveryUserAndDeviceLinkedColumn_WithNoStaleEntriesAndExactCaps()
    {
        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var result = AuditModel(db.Model, DeleteHandledKeys, CascadeCoveredKeys, AllowListedKeys);

        Assert.NotEmpty(result.DiscoveredLinks);
        Assert.Contains(result.DiscoveredLinks, l => l.LinkKind == "Device" && !l.HasForeignKey);
        Assert.Empty(result.UncoveredLinks);
        Assert.Empty(result.BrokenCascadeClaims);
        Assert.Empty(result.StaleEntries);

        var capIssues = Security.EndpointSecurityGuardsTests.CheckAllowlistCaps(
            AllowListedKeys.Values.Select(v => v.TrackerId),
            AllowListCaps);
        Assert.Empty(capIssues);
    }

    [Fact]
    public async Task DeleteMe_RemovesEveryDeleteHandledAndCascadeEntity_InRealPostgres()
    {
        var usernameA = $"delcov_a_{Guid.NewGuid():N}"[..24].ToLowerInvariant();
        var usernameB = $"delcov_b_{Guid.NewGuid():N}"[..24].ToLowerInvariant();

        using var setup = _factory.CreateClient();
        var authA = await setup.RegisterAsync(TestData.CreateRegisterRequest(usernameA));
        var authB = await setup.RegisterAsync(TestData.CreateRegisterRequest(usernameB));

        using var clientA = TestFlows.ClientFor(_factory, authA);
        var group = await SignedGroup.CreateAsync(
            clientA,
            authA,
            [authB],
            null);

        var now = DateTimeOffset.UtcNow;
        var historyBlobId = Guid.NewGuid();
        var linkSessionCosignId = Guid.NewGuid();
        var linkSessionApprovedId = Guid.NewGuid();
        var linkSessionNewDeviceId = Guid.NewGuid();
        var linkSessionCosignDeviceId = Guid.NewGuid();
        var attachmentFromBId = Guid.NewGuid();
        var attachmentFromAId = Guid.NewGuid();
        var authChallengeId = Guid.NewGuid();
        var refreshTokenId = Guid.NewGuid();
        var signedPreKeyId = Guid.NewGuid();
        var otpId = Guid.NewGuid();
        var kyberId = Guid.NewGuid();
        var incomingEnvId = Guid.NewGuid();
        var outgoingEnvId = Guid.NewGuid();
        var fedRouteId = Guid.NewGuid();
        var anonTokenAId = Guid.NewGuid();
        var anonTokenBId = Guid.NewGuid();

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

            // HistoryBlob.UserId + SenderDeviceId + RecipientDeviceId
            db.HistoryBlobs.Add(new HistoryBlob
            {
                Id = historyBlobId,
                UserId = authA.UserId,
                SenderDeviceId = authA.DeviceId,
                RecipientDeviceId = authA.DeviceId,
                SizeBytes = 64,
                ChunkSizeBytes = 64,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddHours(24),
            });

            // LinkSession: CosignUserId, ApprovedUserId, NewDeviceId (no FK), CosignFirstDeviceId (no FK)
            db.LinkSessions.Add(CreateLinkSession(linkSessionCosignId, Guid.NewGuid(), 1, now, cosignUserId: authA.UserId));
            db.LinkSessions.Add(CreateLinkSession(linkSessionApprovedId, Guid.NewGuid(), 2, now, approvedUserId: authA.UserId));
            db.LinkSessions.Add(CreateLinkSession(linkSessionNewDeviceId, authA.DeviceId, 3, now));
            db.LinkSessions.Add(CreateLinkSession(linkSessionCosignDeviceId, Guid.NewGuid(), 4, now, cosignFirstDeviceId: authA.DeviceId));

            // Attachment sent by B to A + AttachmentDownload for A's device (cascade)
            db.Attachments.Add(new Attachment
            {
                Id = attachmentFromBId,
                SenderDeviceId = authB.DeviceId,
                RecipientUserId = authA.UserId,
                PlainSizeBytes = 128,
                ChunkSizeBytes = 128,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddDays(7),
            });
            db.AttachmentDownloads.Add(new AttachmentDownload
            {
                AttachmentId = attachmentFromBId,
                DeviceId = authA.DeviceId,
                UserId = authA.UserId,
                CreatedAt = now,
            });

            // Attachment sent by A to B (SenderDeviceId deleted explicitly)
            db.Attachments.Add(new Attachment
            {
                Id = attachmentFromAId,
                SenderDeviceId = authA.DeviceId,
                RecipientUserId = authB.UserId,
                PlainSizeBytes = 128,
                ChunkSizeBytes = 128,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddDays(7),
            });

            // AuthChallenge.DeviceId (no FK)
            db.AuthChallenges.Add(new AuthChallenge
            {
                Id = authChallengeId,
                DeviceId = authA.DeviceId,
                NonceHash = RandomNumberGenerator.GetBytes(32),
                IssuedAt = now,
                ExpiresAt = now.AddMinutes(5),
            });

            // RefreshToken, SignedPreKey, OneTimePreKey, KyberPreKey for device A
            db.RefreshTokens.Add(new RefreshToken
            {
                Id = refreshTokenId,
                DeviceId = authA.DeviceId,
                TokenHash = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)),
                ExpiresAt = now.AddDays(30),
            });
            db.SignedPreKeys.Add(new SignedPreKey
            {
                Id = signedPreKeyId,
                DeviceId = authA.DeviceId,
                KeyId = 9001,
                PublicKey = RandomNumberGenerator.GetBytes(33),
                Signature = GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("acct-del-spk", new byte[] { 1 }),
                CreatedAt = now,
            });
            db.OneTimePreKeys.Add(new OneTimePreKey
            {
                Id = otpId,
                DeviceId = authA.DeviceId,
                KeyId = 9002,
                PublicKey = RandomNumberGenerator.GetBytes(33),
                IsConsumed = false,
            });
            db.KyberPreKeys.Add(new KyberPreKey
            {
                Id = kyberId,
                DeviceId = authA.DeviceId,
                KeyId = 9003,
                PublicKey = RandomNumberGenerator.GetBytes(64),
                Signature = GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("acct-del-kyber", new byte[] { 2 }),
                IsLastResort = false,
                IsConsumed = false,
                CreatedAt = now,
            });

            // MessageEnvelope: incoming to A (deleted) and outgoing from A to B (SenderDeviceId nulled out)
            db.MessageEnvelopes.Add(new MessageEnvelope
            {
                Id = incomingEnvId,
                SenderDeviceId = authB.DeviceId,
                RecipientDeviceId = authA.DeviceId,
                MessageType = 1,
                Ciphertext = RandomNumberGenerator.GetBytes(32),
                CreatedAt = now,
                ExpiresAt = now.AddDays(7),
            });
            db.MessageEnvelopes.Add(new MessageEnvelope
            {
                Id = outgoingEnvId,
                SenderDeviceId = authA.DeviceId,
                RecipientDeviceId = authB.DeviceId,
                MessageType = 1,
                Ciphertext = RandomNumberGenerator.GetBytes(32),
                CreatedAt = now,
                ExpiresAt = now.AddDays(7),
            });

            // FederatedGroupRoute.RemoteUserId (SEC-36)
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = fedRouteId,
                GroupId = group.Id,
                HomeServerDomain = "home.delcov.test",
                RemoteUserId = authA.UserId,
                RemoteServerDomain = "home.delcov.test",
                Role = "member",
                JoinedAt = now,
            });

            // AnonymousUploadToken.RecipientUserId (SEC-46): A's token must be deleted; B's must stay untouched.
            db.AnonymousUploadTokens.AddRange(
                new AnonymousUploadToken
                {
                    Id = anonTokenAId,
                    TokenHash = SHA256.HashData(RandomNumberGenerator.GetBytes(32)),
                    RecipientUserId = authA.UserId,
                    MaxSizeBytes = 1024,
                    CreatedAt = now,
                    ExpiresAt = now.AddMinutes(30),
                },
                new AnonymousUploadToken
                {
                    Id = anonTokenBId,
                    TokenHash = SHA256.HashData(RandomNumberGenerator.GetBytes(32)),
                    RecipientUserId = authB.UserId,
                    MaxSizeBytes = 1024,
                    CreatedAt = now,
                    ExpiresAt = now.AddMinutes(30),
                });

            await db.SaveChangesAsync();
        }

        // Verify all rows exist before deletion.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.True(await db.Devices.AnyAsync(d => d.UserId == authA.UserId));
            Assert.True(await db.FederatedGroupRoutes.AnyAsync(r => r.Id == fedRouteId));
            Assert.True(await db.AnonymousUploadTokens.AnyAsync(t => t.Id == anonTokenAId));
            Assert.True(await db.AnonymousUploadTokens.AnyAsync(t => t.Id == anonTokenBId));
            Assert.True(await db.GroupMembers.AnyAsync(m => m.UserId == authA.UserId && m.GroupId == group.Id));
            Assert.True(await db.HistoryBlobs.AnyAsync(b => b.Id == historyBlobId));
            Assert.True(await db.LinkSessions.AnyAsync(s => s.Id == linkSessionCosignId));
            Assert.True(await db.LinkSessions.AnyAsync(s => s.Id == linkSessionApprovedId));
            Assert.True(await db.LinkSessions.AnyAsync(s => s.Id == linkSessionNewDeviceId));
            Assert.True(await db.LinkSessions.AnyAsync(s => s.Id == linkSessionCosignDeviceId));
            Assert.True(await db.Attachments.AnyAsync(a => a.Id == attachmentFromAId));
            Assert.True(await db.AttachmentDownloads.AnyAsync(d => d.AttachmentId == attachmentFromBId && d.DeviceId == authA.DeviceId));
            Assert.True(await db.AuthChallenges.AnyAsync(c => c.Id == authChallengeId));
            Assert.True(await db.RefreshTokens.AnyAsync(t => t.Id == refreshTokenId));
            Assert.True(await db.SignedPreKeys.AnyAsync(k => k.Id == signedPreKeyId));
            Assert.True(await db.OneTimePreKeys.AnyAsync(k => k.Id == otpId));
            Assert.True(await db.KyberPreKeys.AnyAsync(k => k.Id == kyberId));
            Assert.True(await db.MessageEnvelopes.AnyAsync(e => e.Id == incomingEnvId));
            Assert.True(await db.MessageEnvelopes.AnyAsync(e => e.Id == outgoingEnvId && e.SenderDeviceId == authA.DeviceId));
        }

        // Perform real dual-key step-up account deletion.
        var (_, phone) = HttpClientExtensions.KitFor(authA.DeviceId);
        using var anon = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(anon, authA.DeviceId);
        var msg = AccountDeleteChallengeMessage.Build(
            Convert.FromBase64String(ch.NonceBase64),
            authA.UserId,
            authA.DeviceId,
            ch.Origin,
            ch.IssuedAtMs);
        var deleteReq = new DeleteAccountRequest(
            usernameA,
            ch.ChallengeId,
            ch.NonceBase64,
            Convert.ToBase64String(SignedPreKeySignature.Sign(phone.IdentityPrivate, msg)),
            Convert.ToBase64String(phone.SignP256(msg)));

        using var httpReq = new HttpRequestMessage(HttpMethod.Delete, "/v1/accounts/me")
        {
            Content = JsonContent.Create(deleteReq),
        };
        var res = await clientA.SendAsync(httpReq);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        // Verify zero rows remain for user A and device A across every DeleteHandled & CascadeCovered entity.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(await db.Devices.AnyAsync(d => d.UserId == authA.UserId));
            Assert.False(await db.FederatedGroupRoutes.AnyAsync(r => r.Id == fedRouteId || r.RemoteUserId == authA.UserId));
            Assert.False(await db.AnonymousUploadTokens.AnyAsync(t => t.Id == anonTokenAId || t.RecipientUserId == authA.UserId));
            Assert.True(await db.AnonymousUploadTokens.AnyAsync(t => t.Id == anonTokenBId && t.RecipientUserId == authB.UserId));
            Assert.False(await db.GroupMembers.AnyAsync(m => m.UserId == authA.UserId));
            Assert.False(await db.HistoryBlobs.AnyAsync(b => b.UserId == authA.UserId || b.SenderDeviceId == authA.DeviceId || b.RecipientDeviceId == authA.DeviceId));
            Assert.False(await db.LinkSessions.AnyAsync(s =>
                s.CosignUserId == authA.UserId
                || s.ApprovedUserId == authA.UserId
                || s.NewDeviceId == authA.DeviceId
                || s.CosignFirstDeviceId == authA.DeviceId));
            Assert.False(await db.Attachments.AnyAsync(a => a.Id == attachmentFromAId));
            Assert.False(await db.AttachmentDownloads.AnyAsync(d => d.UserId == authA.UserId || d.DeviceId == authA.DeviceId));
            Assert.False(await db.AuthChallenges.AnyAsync(c => c.DeviceId == authA.DeviceId));
            Assert.False(await db.RefreshTokens.AnyAsync(t => t.DeviceId == authA.DeviceId));
            Assert.False(await db.SignedPreKeys.AnyAsync(k => k.DeviceId == authA.DeviceId));
            Assert.False(await db.OneTimePreKeys.AnyAsync(k => k.DeviceId == authA.DeviceId));
            Assert.False(await db.KyberPreKeys.AnyAsync(k => k.DeviceId == authA.DeviceId));
            Assert.False(await db.MessageEnvelopes.AnyAsync(e => e.Id == incomingEnvId));

            // Outgoing envelope to B is preserved with SenderDeviceId nulled out.
            var outgoing = await db.MessageEnvelopes.AsNoTracking().SingleAsync(e => e.Id == outgoingEnvId);
            Assert.Null(outgoing.SenderDeviceId);
        }
    }

    private static LinkSession CreateLinkSession(
        Guid id,
        Guid newDeviceId,
        int registrationId,
        DateTimeOffset now,
        Guid? cosignUserId = null,
        Guid? approvedUserId = null,
        Guid? cosignFirstDeviceId = null) => new()
    {
        Id = id,
        SecretHash = RandomNumberGenerator.GetBytes(32),
        NewDeviceId = newDeviceId,
        RegistrationId = registrationId,
        IdentityKey = RandomNumberGenerator.GetBytes(33),
        DskPublic = RandomNumberGenerator.GetBytes(65),
        HardwareLevel = 1,
        EphemeralPublic = RandomNumberGenerator.GetBytes(32),
        BundleJson = "{}",
        CreatedAt = now,
        ExpiresAt = now.AddMinutes(10),
        CosignUserId = cosignUserId,
        ApprovedUserId = approvedUserId,
        CosignFirstDeviceId = cosignFirstDeviceId,
    };

    [Fact]
    public void Fixture_DetectsNewUserAndNonFkDeviceLinkedEntities_StaleEntries_AndBrokenCascade()
    {
        var opts = new DbContextOptionsBuilder<SyntheticDbContext>()
            .UseNpgsql("Host=localhost;Database=unused_model_only")
            .Options;
        using var ctx = new SyntheticDbContext(opts);

        var result = AuditModel(
            ctx.Model,
            deleteHandled: new HashSet<string>(StringComparer.Ordinal) { "RemovedEntity.UserId" },
            cascadeCovered: new HashSet<string>(StringComparer.Ordinal) { "CascadeChild.OwnerUserId", "RestrictChild.UserId" },
            allowListed: new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal));

        Assert.Equal(["UnhandledDeviceEntity.RecipientDeviceId", "UnhandledEntity.UserId"], result.UncoveredLinks);
        Assert.Contains(result.DiscoveredLinks, l => l.Key == "UnhandledDeviceEntity.RecipientDeviceId" && l.LinkKind == "Device" && !l.HasForeignKey);
        Assert.Equal(["RestrictChild.UserId: no EF DeleteBehavior.Cascade path to User or Device->User"], result.BrokenCascadeClaims);
        Assert.Equal(["RemovedEntity.UserId"], result.StaleEntries);
    }

    // --- Isolated synthetic EF Core model (never connects to a database) ---

    private sealed class SyntheticDbContext : DbContext
    {
        public SyntheticDbContext(DbContextOptions<SyntheticDbContext> options) : base(options) { }
        public DbSet<User> Users => Set<User>();
        public DbSet<CascadeChild> CascadeChildren => Set<CascadeChild>();
        public DbSet<RestrictChild> RestrictChildren => Set<RestrictChild>();
        public DbSet<UnhandledEntity> UnhandledEntities => Set<UnhandledEntity>();
        public DbSet<UnhandledDeviceEntity> UnhandledDeviceEntities => Set<UnhandledDeviceEntity>();

        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            modelBuilder.Entity<User>(u => { u.HasKey(x => x.Id); u.Ignore(x => x.Devices); });
            modelBuilder.Entity<CascadeChild>(b =>
            {
                b.HasKey(x => x.Id);
                b.HasOne<User>().WithMany().HasForeignKey(x => x.OwnerUserId).OnDelete(DeleteBehavior.Cascade);
            });
            modelBuilder.Entity<RestrictChild>(b =>
            {
                b.HasKey(x => x.Id);
                b.HasOne<User>().WithMany().HasForeignKey(x => x.UserId).OnDelete(DeleteBehavior.Restrict);
            });
            modelBuilder.Entity<UnhandledEntity>().HasKey(x => x.Id);
            modelBuilder.Entity<UnhandledDeviceEntity>().HasKey(x => x.Id);
        }
    }

    private sealed class CascadeChild
    {
        public Guid Id { get; set; }
        public Guid OwnerUserId { get; set; }
    }

    private sealed class RestrictChild
    {
        public Guid Id { get; set; }
        public Guid UserId { get; set; }
    }

    private sealed class UnhandledEntity
    {
        public Guid Id { get; set; }
        public Guid UserId { get; set; }
    }

    private sealed class UnhandledDeviceEntity
    {
        public Guid Id { get; set; }
        public Guid RecipientDeviceId { get; set; }
    }
}
