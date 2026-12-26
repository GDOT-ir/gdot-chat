using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Metadata;

namespace GdotChat.Tests.Performance;

/// <summary>
/// PERF-34 (Option 1): guarantees the partial text_pattern_ops B-tree index on
/// users("Username") WHERE "IsDeleted" = false stays configured on the EF model
/// alongside the existing unique Username index, and that the EF migration exists.
/// </summary>
public sealed class UserSearchIndexPerf34Tests
{
    private const string PrefixIndexName = "ix_users_username_prefix_active";

    [Fact]
    public void UserModel_ConfiguresPartialTextPatternOpsUsernameIndex_AndPreservesUniqueIndex()
    {
        var opts = new DbContextOptionsBuilder<AppDbContext>()
            .UseNpgsql("Host=127.0.0.1;Database=gdot_perf34_model;Username=u;Password=p")
            .Options;
        using var db = new AppDbContext(opts);

        var entity = db.GetService<IDesignTimeModel>().Model.FindEntityType(typeof(User));
        Assert.NotNull(entity);

        var usernameIndexes = entity.GetIndexes()
            .Where(ix => ix.Properties.Count == 1 && ix.Properties[0].Name == nameof(User.Username))
            .ToList();

        Assert.Contains(usernameIndexes, ix => ix.IsUnique);

        var prefixIndex = Assert.Single(usernameIndexes, ix => ix.GetDatabaseName() == PrefixIndexName);
        Assert.False(prefixIndex.IsUnique);
        Assert.Equal("\"IsDeleted\" = false", prefixIndex.GetFilter());
        var ops = prefixIndex.GetOperators() ?? [];
        Assert.True(ops.Contains("text_pattern_ops"), "ops=[" + string.Join(",", ops) + "] annos=[" + string.Join("; ", prefixIndex.GetAnnotations().Select(a => a.Name + "=" + (a.Value is string[] sa ? string.Join(",", sa) : a.Value))) + "]");
    }

    [Fact]
    public void UserService_SearchByUsernameAsync_UsesActivePrefixFilter()
    {
        var repoRoot = FindRepoRoot();
        var src = File.ReadAllText(Path.Combine(repoRoot, "server/GdotChat.Application/Services/UserService.cs"));
        var idx = src.IndexOf("SearchByUsernameAsync", StringComparison.Ordinal);
        Assert.True(idx >= 0, "SearchByUsernameAsync not found");
        var body = src.Substring(idx, Math.Min(700, src.Length - idx));

        Assert.Contains("!u.IsDeleted", body);
        Assert.Contains("u.Username.StartsWith(q)", body);
        Assert.Contains("OrderBy(u => u.Username)", body);
    }

    [Fact]
    public void Migration_CreatesAndDropsPartialTextPatternOpsIndex()
    {
        var repoRoot = FindRepoRoot();
        var path = Path.Combine(
            repoRoot,
            "server/GdotChat.Infrastructure/Persistence/Migrations/20261226163000_AddUsersUsernamePrefixIndex.cs");
        Assert.True(File.Exists(path), "Missing EF migration file for PERF-34");
        var src = File.ReadAllText(path);
        Assert.Contains("ix_users_username_prefix_active", src);
        Assert.Contains("text_pattern_ops", src);
        Assert.Contains("WHERE \\\"IsDeleted\\\" = false", src);
        Assert.Contains("DROP INDEX IF EXISTS ix_users_username_prefix_active", src);
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (Directory.Exists(Path.Combine(dir.FullName, "server")) &&
                File.Exists(Path.Combine(dir.FullName, "package.json")))
                return dir.FullName;
            dir = dir.Parent;
        }
        throw new DirectoryNotFoundException("Could not locate repo root from " + AppContext.BaseDirectory);
    }
}
