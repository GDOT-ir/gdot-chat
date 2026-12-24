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
/// entity with a UserId / *UserId column or a FK referencing User MUST be classified as:
///   - DeleteHandled (verified by real PostgreSQL integration test below),
///   - CascadeCovered (verified from EF Core DeleteBehavior.Cascade to User or Device->User), or
///   - AllowListed (explicit trackerId + justification, e.g., append-only KT triggers or SEC-36).
///
/// Any future entity referencing users fails this test immediately until handled or allow-listed.
/// Any stale entry (removed entity/property or downgraded cascade) also fails.
/// </summary>
[Collection("Integration")]
public sealed class AccountDeletionCoverageTests
{
    public sealed record AllowlistEntry(string TrackerId, string Reason);

    public sealed record UserLink(string EntityName, string PropertyName)
    {
        public string Key => $"{EntityName}.{PropertyName}";
    }

    public sealed record ModelAuditResult(
        IReadOnlyList<UserLink> DiscoveredLinks,
        IReadOnlyList<string> UncoveredLinks,
        IReadOnlyList<string> BrokenCascadeClaims,
        IReadOnlyList<string> StaleEntries);

    /// <summary>
    /// User-linked columns actively deleted by AccountLifecycleService.DeleteMyAccountAsync
    /// and verified against real PostgreSQL by DeleteMe_RemovesEveryDeleteHandledAndCascadeEntity.
    /// </summary>
    public static readonly IReadOnlySet<string> DeleteHandledKeys = new HashSet<string>(StringComparer.Ordinal)
    {
        "Device.UserId",
        "GroupMember.UserId",
        "HistoryBlob.UserId",
        "LinkSession.CosignUserId",
        "LinkSession.ApprovedUserId",
    };

    /// <summary>
    /// User-linked columns removed via verified EF Core DeleteBehavior.Cascade path to User
    /// (direct FK to User, or FK to Device which cascades from User).
    /// </summary>
    public static readonly IReadOnlySet<string> CascadeCoveredKeys = new HashSet<string>(StringComparer.Ordinal)
    {
        "AttachmentDownload.UserId",
    };

    /// <summary>
    /// Explicitly retained or known-gap user-linked columns.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> AllowListedKeys =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            ["FederatedGroupRoute.RemoteUserId"] = new(
                "SEC-36",
                "Known gap: AccountLifecycleService.DeleteMyAccountAsync does not remove FederatedGroupRoute rows for deleted users."),
            ["KtLeaf.UserId"] = new(
                "SEC-22",
                "Append-only Key Transparency Merkle tree enforced by DB trigger; preserved by design."),
            ["StoredDeviceList.UserId"] = new(
                "SEC-22",
                "Append-only signed device list history enforced by DB trigger; preserved by design."),
            ["ChatGroup.CreatedByUserId"] = new(
                "SEC-22",
                "Restrict FK retained intentionally so existing groups remain valid for other members (User row is tombstoned)."),
            ["GroupMembershipOpRecord.SignerUserId"] = new(
                "SEC-22",
                "Append-only group membership op chain preserved for other members."),
            ["Attachment.RecipientUserId"] = new(
                "SEC-22",
                "Incoming attachments uploaded by other users retain RecipientUserId FK to tombstoned User row."),
            ["AnonymousUploadToken.RecipientUserId"] = new(
                "SEC-46",
                "Short-lived upload token purged on expiry by AttachmentService.PurgeExpiredAsync; not deleted on account deletion."),
        };

    private readonly GdotChatWebApplicationFactory _factory;

    public AccountDeletionCoverageTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    public static ModelAuditResult AuditModel(
        IModel model,
        IReadOnlySet<string> deleteHandled,
        IReadOnlySet<string> cascadeCovered,
        IReadOnlyDictionary<string, AllowlistEntry> allowListed)
    {
        var discovered = new List<UserLink>();
        var entitiesByClr = model.GetEntityTypes()
            .ToDictionary(e => e.ClrType, e => e);

        foreach (var entity in model.GetEntityTypes().OrderBy(e => e.ClrType.Name, StringComparer.Ordinal))
        {
            if (entity.ClrType == typeof(User))
                continue;
            if (entity.IsOwned())
                continue;

            var userFkProps = entity.GetForeignKeys()
                .Where(fk => fk.PrincipalEntityType.ClrType == typeof(User))
                .SelectMany(fk => fk.Properties)
                .Select(p => p.Name)
                .ToHashSet(StringComparer.Ordinal);

            foreach (var prop in entity.GetProperties().OrderBy(p => p.Name, StringComparer.Ordinal))
            {
                var isUserIdName =
                    string.Equals(prop.Name, "UserId", StringComparison.Ordinal)
                    || prop.Name.EndsWith("UserId", StringComparison.Ordinal);

                if (isUserIdName || userFkProps.Contains(prop.Name))
                {
                    discovered.Add(new UserLink(entity.ClrType.Name, prop.Name));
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
            if (entity is null || !HasCascadePathToUser(entity, entitiesByClr))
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

    private static bool HasCascadePathToUser(IEntityType entity, Dictionary<Type, IEntityType> entitiesByClr)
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
    public void RealAppDbContext_CoversEveryUserLinkedColumn_WithNoStaleEntries()
    {
        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var result = AuditModel(db.Model, DeleteHandledKeys, CascadeCoveredKeys, AllowListedKeys);

        Assert.NotEmpty(result.DiscoveredLinks);
        Assert.Empty(result.UncoveredLinks);
        Assert.Empty(result.BrokenCascadeClaims);
        Assert.Empty(result.StaleEntries);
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
            Convert.ToBase64String(Encoding.UTF8.GetBytes("cov-group")));

        var now = DateTimeOffset.UtcNow;
        var historyBlobId = Guid.NewGuid();
        var linkSessionCosignId = Guid.NewGuid();
        var linkSessionApprovedId = Guid.NewGuid();
        var attachmentId = Guid.NewGuid();

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

            // Seed HistoryBlob.UserId for user A.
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

            // Seed LinkSession.CosignUserId and LinkSession.ApprovedUserId for user A.
            db.LinkSessions.Add(new LinkSession
            {
                Id = linkSessionCosignId,
                SecretHash = RandomNumberGenerator.GetBytes(32),
                NewDeviceId = Guid.NewGuid(),
                RegistrationId = 1,
                IdentityKey = RandomNumberGenerator.GetBytes(33),
                DskPublic = RandomNumberGenerator.GetBytes(65),
                HardwareLevel = 1,
                EphemeralPublic = RandomNumberGenerator.GetBytes(32),
                BundleJson = "{}",
                CreatedAt = now,
                ExpiresAt = now.AddMinutes(10),
                CosignUserId = authA.UserId,
            });
            db.LinkSessions.Add(new LinkSession
            {
                Id = linkSessionApprovedId,
                SecretHash = RandomNumberGenerator.GetBytes(32),
                NewDeviceId = Guid.NewGuid(),
                RegistrationId = 2,
                IdentityKey = RandomNumberGenerator.GetBytes(33),
                DskPublic = RandomNumberGenerator.GetBytes(65),
                HardwareLevel = 1,
                EphemeralPublic = RandomNumberGenerator.GetBytes(32),
                BundleJson = "{}",
                CreatedAt = now,
                ExpiresAt = now.AddMinutes(10),
                ApprovedUserId = authA.UserId,
            });

            // Seed AttachmentDownload.UserId for user A's device (covered by Device -> AttachmentDownload cascade).
            db.Attachments.Add(new Attachment
            {
                Id = attachmentId,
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
                AttachmentId = attachmentId,
                DeviceId = authA.DeviceId,
                UserId = authA.UserId,
                CreatedAt = now,
            });

            await db.SaveChangesAsync();
        }

        // Verify all rows exist before deletion.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.True(await db.Devices.AnyAsync(d => d.UserId == authA.UserId));
            Assert.True(await db.GroupMembers.AnyAsync(m => m.UserId == authA.UserId && m.GroupId == group.Id));
            Assert.True(await db.HistoryBlobs.AnyAsync(b => b.Id == historyBlobId));
            Assert.True(await db.LinkSessions.AnyAsync(s => s.Id == linkSessionCosignId));
            Assert.True(await db.LinkSessions.AnyAsync(s => s.Id == linkSessionApprovedId));
            Assert.True(await db.AttachmentDownloads.AnyAsync(d => d.AttachmentId == attachmentId && d.UserId == authA.UserId));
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

        // Verify zero rows remain for user A across every DeleteHandled and CascadeCovered entity.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(await db.Devices.AnyAsync(d => d.UserId == authA.UserId));
            Assert.False(await db.GroupMembers.AnyAsync(m => m.UserId == authA.UserId));
            Assert.False(await db.HistoryBlobs.AnyAsync(b => b.UserId == authA.UserId));
            Assert.False(await db.LinkSessions.AnyAsync(s => s.CosignUserId == authA.UserId || s.ApprovedUserId == authA.UserId));
            Assert.False(await db.AttachmentDownloads.AnyAsync(d => d.UserId == authA.UserId));
        }
    }

    [Fact]
    public void Fixture_DetectsNewUserLinkedEntity_StaleEntries_AndBrokenCascade()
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

        Assert.Equal(["UnhandledEntity.UserId"], result.UncoveredLinks);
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
}
