using System.Reflection;
using System.Text.RegularExpressions;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;

namespace GdotChat.Tests.Performance;

/// <summary>
/// PERF-42: Verifies declared [ExpectUniqueIndex] invariants against EF Core model metadata,
/// rejects redundant leading-prefix non-unique indexes, and flags unbacked uniqueness comments.
/// </summary>
public sealed class UniqueIndexInvariantGuardTests
{
    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "package.json"))) dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("Could not locate repo root.");
    }

    private static AppDbContext CreateModelContext() => new(
        new DbContextOptionsBuilder<AppDbContext>().UseInMemoryDatabase($"perf42-{Guid.NewGuid():N}").Options);

    private static string[] Props(IIndex idx) => idx.Properties.Select(p => p.Name).ToArray();

    private static bool IsStrictPrefix(string[] wide, string[] narrow) =>
        wide.Length > narrow.Length && narrow.Select((p, i) => string.Equals(p, wide[i], StringComparison.Ordinal)).All(x => x);

    public static List<string> FindRedundantPrefixIndexes(IModel model)
    {
        var issues = new List<string>();
        foreach (var entity in model.GetEntityTypes())
        {
            var indexes = entity.GetIndexes().ToList();
            foreach (var narrow in indexes.Where(i => !i.IsUnique))
            {
                var np = Props(narrow); var nf = narrow.GetFilter();
                foreach (var wide in indexes)
                {
                    if (ReferenceEquals(narrow, wide) || !string.Equals(nf, wide.GetFilter(), StringComparison.Ordinal)) continue;
                    if (IsStrictPrefix(Props(wide), np))
                    {
                        issues.Add($"{entity.ClrType.Name}: non-unique ({string.Join(", ", np)}) shadowed by ({string.Join(", ", Props(wide))}).");
                        break;
                    }
                }
            }
        }
        return issues;
    }

    public static List<string> FindMissingDeclaredUniqueIndexes(IModel model, IEnumerable<Type> configTypes)
    {
        var issues = new List<string>();
        foreach (var cfg in configTypes)
        {
            var attrs = cfg.GetCustomAttributes<ExpectUniqueIndexAttribute>(inherit: false).ToList();
            if (attrs.Count == 0) continue;
            var iface = cfg.GetInterfaces().FirstOrDefault(i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(IEntityTypeConfiguration<>));
            if (iface is null) continue;
            var entityType = iface.GetGenericArguments()[0];
            var efEntity = model.FindEntityType(entityType);
            if (efEntity is null) { issues.Add($"{cfg.Name}: entity missing in model."); continue; }
            foreach (var attr in attrs)
            {
                var match = efEntity.GetIndexes().FirstOrDefault(idx =>
                    idx.IsUnique && Props(idx).SequenceEqual(attr.Properties, StringComparer.Ordinal) &&
                    string.Equals(idx.GetFilter(), attr.Filter, StringComparison.Ordinal));
                if (match is null)
                    issues.Add($"{entityType.Name} ({cfg.Name}): missing UNIQUE ({string.Join(", ", attr.Properties)}){(attr.Filter is null ? "" : $" WHERE {attr.Filter}")}.");
            }
        }
        return issues;
    }

    public static List<string> FindUnbackedUniquenessComments(string configDir)
    {
        var issues = new List<string>();
        var re = new Regex(@"//\s*(One active .+ per |Unique per |At most one .+ per )", RegexOptions.IgnoreCase);
        foreach (var file in Directory.EnumerateFiles(configDir, "*Configuration.cs"))
        {
            var text = File.ReadAllText(file);
            if (re.IsMatch(text) && !text.Contains(".IsUnique()", StringComparison.Ordinal) && !text.Contains("[ExpectUniqueIndex(", StringComparison.Ordinal))
                issues.Add($"{Path.GetFileName(file)}: uniqueness comment has no IsUnique() or [ExpectUniqueIndex].");
        }
        return issues;
    }

    private sealed class SyntheticEntity { public int Id { get; set; } public int GroupId { get; set; } public int UserId { get; set; } public DateTimeOffset? LeftAt { get; set; } }
    [ExpectUniqueIndex("GroupId", "UserId", Filter = "\"LeftAt\" IS NULL")]
    private sealed class SyntheticBadConfig : IEntityTypeConfiguration<SyntheticEntity>
    {
        public void Configure(Microsoft.EntityFrameworkCore.Metadata.Builders.EntityTypeBuilder<SyntheticEntity> b)
        { b.HasKey(x => x.Id); b.HasIndex(x => x.GroupId); b.HasIndex(x => new { x.GroupId, x.UserId }); }
    }
    [ExpectUniqueIndex("GroupId", "UserId", Filter = "\"LeftAt\" IS NULL")]
    private sealed class SyntheticGoodConfig : IEntityTypeConfiguration<SyntheticEntity>
    {
        public void Configure(Microsoft.EntityFrameworkCore.Metadata.Builders.EntityTypeBuilder<SyntheticEntity> b)
        { b.HasKey(x => x.Id); b.HasIndex(x => new { x.GroupId, x.UserId }).IsUnique().HasFilter("\"LeftAt\" IS NULL"); }
    }

    [Fact]
    public void Perf42_SelfTest_DetectsRedundantPrefixAndMissingUniqueIndex()
    {
        var badMb = new ModelBuilder(); new SyntheticBadConfig().Configure(badMb.Entity<SyntheticEntity>());
        var badModel = badMb.FinalizeModel();
        Assert.Single(FindRedundantPrefixIndexes(badModel));
        Assert.Single(FindMissingDeclaredUniqueIndexes(badModel, [typeof(SyntheticBadConfig)]));
        var goodMb = new ModelBuilder(); new SyntheticGoodConfig().Configure(goodMb.Entity<SyntheticEntity>());
        var goodModel = goodMb.FinalizeModel();
        Assert.Empty(FindRedundantPrefixIndexes(goodModel));
        Assert.Empty(FindMissingDeclaredUniqueIndexes(goodModel, [typeof(SyntheticGoodConfig)]));
    }

    [Fact]
    public void Perf42_AllEntitiesExceptPerf38AndPerf39_SatisfyUniqueIndexInvariants()
    {
        using var ctx = CreateModelContext();
        var cfgTypes = typeof(AppDbContext).Assembly.GetTypes()
            .Where(t => !t.IsAbstract && t.Name.EndsWith("Configuration", StringComparison.Ordinal))
            .Where(t => t.Name != "FederatedGroupRouteConfiguration" && t.Name != "GroupMemberConfiguration").ToList();
        var prefix = FindRedundantPrefixIndexes(ctx.Model).Where(i => !i.StartsWith("FederatedGroupRoute:", StringComparison.Ordinal));
        var uniq = FindMissingDeclaredUniqueIndexes(ctx.Model, cfgTypes);
        var comments = FindUnbackedUniquenessComments(Path.Combine(FindRepoRoot(), "server/GdotChat.Infrastructure/Persistence/Configurations"));
        var all = prefix.Concat(uniq).Concat(comments).ToList();
        Assert.True(all.Count == 0, "Unique-index violations:\n" + string.Join("\n", all));
    }

    [Fact]
    public void Perf38_FederatedGroupRoute_HasUniqueCompositeIndexAndNoRedundantPrefix()
    {
        using var ctx = CreateModelContext();
        var prefix = FindRedundantPrefixIndexes(ctx.Model).Where(i => i.StartsWith("FederatedGroupRoute:", StringComparison.Ordinal));
        var uniq = FindMissingDeclaredUniqueIndexes(ctx.Model, [typeof(GdotChat.Infrastructure.Persistence.Configurations.FederatedGroupRouteConfiguration)]);
        var all = prefix.Concat(uniq).ToList();
        Assert.True(all.Count == 0, "PERF-38 violations:\n" + string.Join("\n", all));
    }

    [Fact]
    public void Perf39_GroupMember_HasFilteredUniqueActiveMembershipIndex()
    {
        using var ctx = CreateModelContext();
        var uniq = FindMissingDeclaredUniqueIndexes(ctx.Model, [typeof(GdotChat.Infrastructure.Persistence.Configurations.GroupMemberConfiguration)]);
        Assert.True(uniq.Count == 0, "PERF-39 violations:\n" + string.Join("\n", uniq));
    }
}
