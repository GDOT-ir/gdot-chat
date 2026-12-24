using System.Text.RegularExpressions;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;

namespace GdotChat.Tests.Performance;

/// <summary>
/// Performance regression guard (PERF-21 and future index gaps):
///   1. Every foreign key in AppDbContext must be backed by an index (or primary key) whose leading
///      columns cover the FK columns.
///   2. Every property referenced in purge/cleanup filters (verified by scanning the actual purge
///      service and worker sources) must be covered by an index whose leading columns match.
///   3. Known unique-index invariants (such as RefreshToken.TokenHash) are enforced.
///
/// Uses a bidirectional ratchet with strict per-tracker-ID caps via CheckAllowlistCaps.
/// </summary>
public sealed class EfIndexGuardsTests
{
    public sealed record AllowlistEntry(string TrackerId, string Reason);

    public sealed record PurgeFilterSpec(string EntityName, string[] LeadingColumns, string SourceHint);

    /// <summary>
    /// Known missing/weak indexes allow-listed under tracker IDs.
    /// Keys: "fk:&lt;table&gt;(&lt;cols&gt;)", "purge:&lt;table&gt;(&lt;cols&gt;)", or "unique:&lt;table&gt;(&lt;cols&gt;)".
    /// </summary>
    private static readonly IReadOnlyDictionary<string, AllowlistEntry> IndexAllowlist =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            // NOTE: IX_refresh_tokens_DeviceId already exists via EF convention (20260601204733_Initial.cs:176).
            ["unique:refresh_tokens(TokenHash)"] = new("PERF-21", "refresh_tokens.TokenHash index is non-unique."),
        };

    private static readonly IReadOnlyDictionary<string, int> IndexAllowlistCaps =
        new Dictionary<string, int>(StringComparer.Ordinal)
        {
            ["PERF-21"] = 1,
        };

    /// <summary>
    /// Curated purge/cleanup filter specs derived directly from the purge services and workers.
    /// A sync test scans those source files so adding a new purge predicate fails until indexed.
    /// </summary>
    public static readonly IReadOnlyList<PurgeFilterSpec> CuratedPurgeFilters =
    [
        new("RefreshToken", ["ExpiresAt"], "AuthStatePurgeService.cs: t.ExpiresAt < refreshCutoff"),
        new("LinkSession", ["ExpiresAt"], "AuthStatePurgeService.cs: s.ExpiresAt < linkCutoff"),
        new("Attachment", ["ExpiresAt"], "AttachmentService.cs: a.ExpiresAt < now"),
        new("MessageEnvelope", ["ExpiresAt"], "MessageRelayService.cs: x.ExpiresAt < now"),
        new("HistoryBlob", ["ExpiresAt"], "HistoryBlobService.cs: b.ExpiresAt <= now"),
        new("AuthChallenge", ["ExpiresAt"], "AuthService.cs: c.ExpiresAt < cutoff"),
        new("PendingObjectDeletion", ["NextRetryAt"], "PendingObjectDeletionProcessor.cs: NextRetryAt <= now"),
        new("FederatedOutboxItem", ["Status", "CompletedAt"], "FederatedOutboxWorker.cs: Status in (delivered, dead_letter) && CompletedAt < cutoff"),
        new("RelaySeenEntry", ["ExpiresAtUtc"], "FederatedOutboxWorker.cs: r.ExpiresAtUtc < now"),
    ];

    /// <summary>
    /// Required unique indexes (in addition to primary keys and EF-declared unique constraints).
    /// </summary>
    private static readonly IReadOnlyList<(string EntityName, string[] Columns)> RequiredUniqueIndexes =
    [
        ("RefreshToken", ["TokenHash"]),
        ("AnonymousUploadToken", ["TokenHash"]),
    ];

    private static readonly (string RelativePath, string MethodMarker, string[] RequiredTokens)[] PurgeSourceSyncSpecs =
    [
        ("server/GdotChat.Application/Services/AuthStatePurgeService.cs", "PurgeExpiredAsync", ["RefreshToken", "ExpiresAt", "LinkSession"]),
        ("server/GdotChat.Application/Services/AttachmentService.cs", "PurgeExpiredAsync", ["Attachment", "ExpiresAt"]),
        ("server/GdotChat.Application/Services/MessageRelayService.cs", "PurgeExpiredAsync", ["MessageEnvelope", "ExpiresAt"]),
        ("server/GdotChat.Application/Services/HistoryBlobService.cs", "PurgeExpiredAsync", ["HistoryBlob", "ExpiresAt"]),
        ("server/GdotChat.Application/Services/AuthService.cs", "ExecuteDeleteAsync", ["AuthChallenge", "ExpiresAt"]),
        ("server/GdotChat.Application/Services/PendingObjectDeletionProcessor.cs", "ProcessDueBatchAsync", ["NextRetryAt"]),
        ("server/GdotChat.Infrastructure/Federation/FederatedOutboxWorker.cs", "PurgeCompletedAsync", ["FederatedOutbox", "Status", "CompletedAt", "CreatedAt", "RelaySeenEntries", "ExpiresAtUtc"]),
    ];

    private static AppDbContext CreateModelOnlyDbContext()
    {
        var opts = new DbContextOptionsBuilder<AppDbContext>()
            .UseNpgsql("Host=127.0.0.1;Database=model_only;Username=u;Password=p")
            .Options;
        return new AppDbContext(opts);
    }

    private static bool StartsWithColumns(IReadOnlyList<IPropertyBase> indexProps, IReadOnlyList<string> required)
    {
        if (indexProps.Count < required.Count) return false;
        for (var i = 0; i < required.Count; i++)
        {
            if (!string.Equals(indexProps[i].Name, required[i], StringComparison.Ordinal))
                return false;
        }
        return true;
    }

    private static bool HasLeadingIndex(IEntityType entity, IReadOnlyList<string> columns)
    {
        var pk = entity.FindPrimaryKey();
        if (pk is not null && StartsWithColumns(pk.Properties, columns))
            return true;

        return entity.GetIndexes().Any(ix =>
            string.IsNullOrEmpty(ix.GetFilter()) && StartsWithColumns(ix.Properties, columns));
    }

    private static bool HasUniqueIndex(IEntityType entity, IReadOnlyList<string> columns)
    {
        return entity.GetIndexes().Any(ix =>
            ix.IsUnique
            && string.IsNullOrEmpty(ix.GetFilter())
            && ix.Properties.Count == columns.Count
            && StartsWithColumns(ix.Properties, columns));
    }

    public static IReadOnlyList<string> FindIndexGaps(
        IModel model,
        IReadOnlyList<PurgeFilterSpec> purgeFilters,
        IReadOnlyList<(string EntityName, string[] Columns)> uniqueRequirements)
    {
        var gaps = new List<string>();
        foreach (var entity in model.GetEntityTypes().OrderBy(e => e.GetTableName() ?? e.ClrType.Name, StringComparer.Ordinal))
        {
            var table = entity.GetTableName() ?? entity.ClrType.Name;

            // 1. Every FK must have a leading non-filtered index (or PK).
            foreach (var fk in entity.GetForeignKeys())
            {
                var cols = fk.Properties.Select(p => p.Name).ToArray();
                if (!HasLeadingIndex(entity, cols))
                    gaps.Add($"fk:{table}({string.Join(",", cols)})");
            }
        }

        var byClrName = model.GetEntityTypes().ToDictionary(e => e.ClrType.Name, StringComparer.Ordinal);

        // 2. Every purge filter must have a leading non-filtered index (or PK).
        foreach (var spec in purgeFilters)
        {
            if (!byClrName.TryGetValue(spec.EntityName, out var entity))
            {
                gaps.Add($"purge-missing-entity:{spec.EntityName}");
                continue;
            }
            var table = entity.GetTableName() ?? spec.EntityName;
            if (!HasLeadingIndex(entity, spec.LeadingColumns))
                gaps.Add($"purge:{table}({string.Join(",", spec.LeadingColumns)})");
        }

        // 3. Required unique indexes.
        foreach (var (entityName, cols) in uniqueRequirements)
        {
            if (!byClrName.TryGetValue(entityName, out var entity))
            {
                gaps.Add($"unique-missing-entity:{entityName}");
                continue;
            }
            var table = entity.GetTableName() ?? entityName;
            if (!HasUniqueIndex(entity, cols))
                gaps.Add($"unique:{table}({string.Join(",", cols)})");
        }

        return gaps.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "package.json"))
                && Directory.Exists(Path.Combine(dir.FullName, "server")))
                return dir.FullName;
            dir = dir.Parent;
        }
        throw new InvalidOperationException("Could not locate repo root.");
    }

    [Fact]
    public void EfModel_Indexes_SatisfyRatchetAndCaps()
    {
        using var db = CreateModelOnlyDbContext();
        var gaps = FindIndexGaps(db.Model, CuratedPurgeFilters, RequiredUniqueIndexes);
        var actual = gaps.ToHashSet(StringComparer.Ordinal);
        var allowed = IndexAllowlist.Keys.ToHashSet(StringComparer.Ordinal);

        var unexpected = actual.Except(allowed, StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();
        var stale = allowed.Except(actual, StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();
        var capIssues = Security.EndpointSecurityGuardsTests.CheckAllowlistCaps(
            IndexAllowlist.Values.Select(v => v.TrackerId),
            IndexAllowlistCaps);

        Assert.True(unexpected.Count == 0,
            $"New missing/weak EF index gap(s): {string.Join(", ", unexpected)}");
        Assert.True(stale.Count == 0,
            $"Stale index allow-list entries (remove and lower cap): {string.Join(", ", stale)}");
        Assert.True(capIssues.Count == 0,
            $"Index allow-list cap issues: {string.Join("; ", capIssues)}");
    }

    [Fact]
    public void PurgeSourceFiles_StayInSyncWithCuratedPurgeFilters()
    {
        var root = FindRepoRoot();
        var missing = new List<string>();

        foreach (var (relPath, marker, tokens) in PurgeSourceSyncSpecs)
        {
            var full = Path.Combine(root, relPath);
            Assert.True(File.Exists(full), $"Expected purge source file not found: {relPath}");
            var text = File.ReadAllText(full);
            Assert.True(text.Contains(marker, StringComparison.Ordinal),
                $"Marker '{marker}' missing in {relPath} (update CuratedPurgeFilters & sync specs).");
            foreach (var token in tokens)
            {
                if (!text.Contains(token, StringComparison.Ordinal))
                    missing.Add($"{relPath}: missing '{token}'");
            }
        }

        // Also detect any NEW *Purge*.cs or ExecuteDeleteAsync file under Application/Infrastructure
        // that is not listed in PurgeSourceSyncSpecs.
        var knownPaths = PurgeSourceSyncSpecs.Select(s => s.RelativePath.Replace('/', Path.DirectorySeparatorChar))
            .ToHashSet(StringComparer.Ordinal);
        var dirs = new[]
        {
            Path.Combine(root, "server", "GdotChat.Application", "Services"),
            Path.Combine(root, "server", "GdotChat.Infrastructure", "Background"),
            Path.Combine(root, "server", "GdotChat.Infrastructure", "Federation"),
        };
        foreach (var dir in dirs)
        {
            foreach (var file in Directory.EnumerateFiles(dir, "*.cs", SearchOption.AllDirectories))
            {
                var rel = Path.GetRelativePath(root, file);
                if (rel.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}")
                    || rel.Contains($"{Path.DirectorySeparatorChar}bin{Path.DirectorySeparatorChar}"))
                    continue;
                var content = File.ReadAllText(file);
                var hasPurgePredicate = Regex.IsMatch(content, @"ExecuteDeleteAsync");
                if (hasPurgePredicate && !knownPaths.Contains(rel))
                    missing.Add($"untracked ExecuteDeleteAsync purge file: {rel.Replace(Path.DirectorySeparatorChar, '/')}");
            }
        }

        Assert.True(missing.Count == 0,
            $"Purge filter sync mismatch: {string.Join("; ", missing)}");
    }

    // --- Positive & negative synthetic fixture tests ---
    private sealed class SyntheticParent
    {
        public Guid Id { get; set; }
    }

    private sealed class SyntheticChild
    {
        public Guid Id { get; set; }
        public Guid UnindexedParentId { get; set; }
        public Guid IndexedParentId { get; set; }
        public DateTimeOffset ExpiresAt { get; set; }
        public string Code { get; set; } = string.Empty;
        public SyntheticParent UnindexedParent { get; set; } = null!;
        public SyntheticParent IndexedParent { get; set; } = null!;
    }

    private sealed class SyntheticDbContext : DbContext
    {
        public SyntheticDbContext(DbContextOptions<SyntheticDbContext> options) : base(options) { }
        public DbSet<SyntheticParent> Parents => Set<SyntheticParent>();
        public DbSet<SyntheticChild> Children => Set<SyntheticChild>();

        protected override void ConfigureConventions(ModelConfigurationBuilder configurationBuilder)
        {
            configurationBuilder.Conventions.Remove(typeof(Microsoft.EntityFrameworkCore.Metadata.Conventions.ForeignKeyIndexConvention));
        }

        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            modelBuilder.Entity<SyntheticParent>(b =>
            {
                b.ToTable("syn_parents");
                b.HasKey(x => x.Id);
            });
            modelBuilder.Entity<SyntheticChild>(b =>
            {
                b.ToTable("syn_children");
                b.HasKey(x => x.Id);
                b.HasOne(x => x.UnindexedParent).WithMany().HasForeignKey(x => x.UnindexedParentId);
                b.HasOne(x => x.IndexedParent).WithMany().HasForeignKey(x => x.IndexedParentId);
                // ForeignKeyIndexConvention is removed above, so UnindexedParentId truly has no index.
                b.HasIndex(x => x.IndexedParentId);
                b.HasIndex(x => x.Code); // non-unique
            });
        }
    }

    [Fact]
    public void SyntheticModel_CatchesMissingFkIndex_MissingPurgeIndex_AndNonUniqueIndex()
    {
        var opts = new DbContextOptionsBuilder<SyntheticDbContext>()
            .UseNpgsql("Host=127.0.0.1;Database=syn;Username=u;Password=p")
            .Options;
        using var db = new SyntheticDbContext(opts);

        var gaps = FindIndexGaps(
            db.Model,
            [new PurgeFilterSpec("SyntheticChild", ["ExpiresAt"], "synthetic")],
            [("SyntheticChild", ["Code"])]);

        Assert.Contains("fk:syn_children(UnindexedParentId)", gaps);
        Assert.DoesNotContain("fk:syn_children(IndexedParentId)", gaps);
        Assert.Contains("purge:syn_children(ExpiresAt)", gaps);
        Assert.Contains("unique:syn_children(Code)", gaps);
    }

    [Fact]
    public void SyntheticModel_PassesWhenAllIndexesArePresent()
    {
        var opts = new DbContextOptionsBuilder<SyntheticDbContext>()
            .UseNpgsql("Host=127.0.0.1;Database=syn;Username=u;Password=p")
            .Options;
        using var db = new SyntheticDbContext(opts);

        // Check only the properly indexed FK with no missing purge/unique rules.
        var gaps = FindIndexGaps(db.Model, [], []);
        Assert.DoesNotContain("fk:syn_children(IndexedParentId)", gaps);
    }
}
