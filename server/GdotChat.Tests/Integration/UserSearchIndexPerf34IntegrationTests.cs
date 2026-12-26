using System.Text.Json;
using GdotChat.Application.Interfaces;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-34 (Option 1): real PostgreSQL verification that ix_users_username_prefix_active
/// exists with text_pattern_ops and partial filter WHERE ("IsDeleted" = false), that
/// EXPLAIN chooses an Index Scan for the prefix LIKE query, and that SearchByUsernameAsync
/// returns only active matching users in sorted order.
/// </summary>
[Collection("Integration")]
public sealed class UserSearchIndexPerf34IntegrationTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public UserSearchIndexPerf34IntegrationTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    [Fact]
    public async Task PartialTextPatternOpsIndex_ExistsInPostgres_AndIsUsedByExplain()
    {
        var prefix = "p34_" + Guid.NewGuid().ToString("N")[..8];
        var createdIds = new List<Guid>();

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var users = scope.ServiceProvider.GetRequiredService<IUserService>();

        try
        {
            // Isolated fixture rows: 2 active matching, 1 deleted matching, 1 active non-matching.
            var activeA = new User { Id = Guid.NewGuid(), Username = prefix + "_alpha", CreatedAt = DateTimeOffset.UtcNow };
            var activeB = new User { Id = Guid.NewGuid(), Username = prefix + "_beta", CreatedAt = DateTimeOffset.UtcNow };
            var deleted = new User { Id = Guid.NewGuid(), Username = prefix + "_gone", IsDeleted = true, DeletedAt = DateTimeOffset.UtcNow, CreatedAt = DateTimeOffset.UtcNow };
            var other = new User { Id = Guid.NewGuid(), Username = "zzz_" + Guid.NewGuid().ToString("N")[..8], CreatedAt = DateTimeOffset.UtcNow };
            createdIds.AddRange([activeA.Id, activeB.Id, deleted.Id, other.Id]);
            db.Users.AddRange(activeA, activeB, deleted, other);
            await db.SaveChangesAsync();

            var found = await users.SearchByUsernameAsync(prefix, 10);
            Assert.Equal([activeA.Username, activeB.Username], found.Select(u => u.Username).ToList());

            var connStr = db.Database.GetConnectionString()!;
            await using var conn = new NpgsqlConnection(connStr);
            await conn.OpenAsync();

            await using (var idxCmd = conn.CreateCommand())
            {
                idxCmd.CommandText = "SELECT indexdef FROM pg_indexes WHERE tablename = 'users' AND indexname = 'ix_users_username_prefix_active'";
                var indexDef = (string?)await idxCmd.ExecuteScalarAsync();
                Assert.NotNull(indexDef);
                Assert.Contains("text_pattern_ops", indexDef, StringComparison.OrdinalIgnoreCase);
                Assert.Contains("IsDeleted", indexDef, StringComparison.Ordinal);
                Assert.Contains("false", indexDef, StringComparison.OrdinalIgnoreCase);
            }

            // Force planner away from seqscan on tiny test tables to prove the index is eligible
            // and matches the exact EF-generated query predicates.
            await using var tx = await conn.BeginTransactionAsync();
            await using (var setCmd = conn.CreateCommand())
            {
                setCmd.Transaction = tx;
                setCmd.CommandText = "SET LOCAL enable_seqscan = off";
                await setCmd.ExecuteNonQueryAsync();
            }
            await using (var explainCmd = conn.CreateCommand())
            {
                explainCmd.Transaction = tx;
                explainCmd.CommandText =
                    "EXPLAIN (FORMAT JSON) SELECT \"Id\", \"Username\" FROM users " +
                    "WHERE NOT \"IsDeleted\" AND \"Username\" LIKE @p ORDER BY \"Username\" LIMIT 10";
                explainCmd.Parameters.AddWithValue("p", prefix + "%");
                var json = (string)(await explainCmd.ExecuteScalarAsync())!;
                using var doc = JsonDocument.Parse(json);
                var planText = doc.RootElement.GetRawText();
                Assert.Contains("ix_users_username_prefix_active", planText, StringComparison.Ordinal);
                Assert.Contains("Index", planText, StringComparison.Ordinal);
            }
            await tx.RollbackAsync();
        }
        finally
        {
            if (createdIds.Count > 0)
            {
                await db.Users.Where(u => createdIds.Contains(u.Id)).ExecuteDeleteAsync();
            }
        }
    }
}
