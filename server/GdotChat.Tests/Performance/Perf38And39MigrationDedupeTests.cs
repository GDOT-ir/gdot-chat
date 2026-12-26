using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql;
using Xunit;

namespace GdotChat.Tests.Performance;

/// <summary>
/// GAP 1 / PERF-38 &amp; PERF-39: Real PostgreSQL migration-upgrade test running inside an isolated
/// temporary database (never touches mongo-local or the shared integration schema).
/// Migrates to just before 20261226213000, seeds duplicate federated_group_routes (active + left +
/// multiple active + identical-JoinedAt tie-break) and duplicate active group_members (plus multiple
/// historical left rows), applies both migrations, and verifies exact survivors and indexes.
/// </summary>
[Collection("Integration")]
public sealed class Perf38And39MigrationDedupeTests
{
    private const string PreMigration = "20261226185500_PurgeUnverifiedFederatedGroupOps";
    private readonly GdotChatWebApplicationFactory _factory;

    public Perf38And39MigrationDedupeTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task Migrations_20261226213000_And_20261226213500_DedupeCorrectly_AndHardenIndexes()
    {
        var tempDb = $"gdot_dedupe_{Guid.NewGuid():N}";
        var adminCsb = new NpgsqlConnectionStringBuilder(_factory.ConnectionString);
        var tempCsb = new NpgsqlConnectionStringBuilder(_factory.ConnectionString) { Database = tempDb };

        await using (var adminConn = new NpgsqlConnection(adminCsb.ConnectionString))
        {
            await adminConn.OpenAsync();
            await using var create = adminConn.CreateCommand();
            create.CommandText = $"CREATE DATABASE \"{tempDb}\";";
            await create.ExecuteNonQueryAsync();
        }

        try
        {
            var opts = new DbContextOptionsBuilder<AppDbContext>()
                .UseNpgsql(tempCsb.ConnectionString)
                .Options;

            await using var db = new AppDbContext(opts);
            var migrator = db.GetService<IMigrator>();

            // Step 1: migrate to just BEFORE PERF-38 / PERF-39.
            await migrator.MigrateAsync(PreMigration);

            var t0 = new DateTimeOffset(2026, 12, 20, 10, 0, 0, TimeSpan.Zero);
            var t1 = t0.AddHours(1);
            var t2 = t0.AddHours(2);

            var groupId = Guid.NewGuid();
            var userA = Guid.NewGuid();
            var userB = Guid.NewGuid();
            var userC = Guid.NewGuid();
            var u1 = Guid.NewGuid();
            var u2 = Guid.NewGuid();
            var u3 = Guid.NewGuid();
            var u4 = Guid.NewGuid();
            var u5 = Guid.NewGuid();

            // Deterministic low/high UUIDs for Id DESC tie-break assertions
            var routeTieLow = Guid.Parse("00000000-0000-0000-0000-000000000010");
            var routeTieHigh = Guid.Parse("00000000-0000-0000-0000-000000000020");
            var routeActiveOlderWinsOverLeft = Guid.NewGuid();
            var routeActiveNewerWins = Guid.NewGuid();
            var routeInactiveNewerWins = Guid.NewGuid();
            var routeDistinct = Guid.NewGuid();

            var gmTieLow = Guid.Parse("00000000-0000-0000-0000-000000000100");
            var gmTieHigh = Guid.Parse("00000000-0000-0000-0000-000000000200");
            var gmUserALeft1 = Guid.NewGuid();
            var gmUserALeft2 = Guid.NewGuid();
            var gmUserAActiveWinner = Guid.NewGuid();
            var gmUserCLeft1 = Guid.NewGuid();
            var gmUserCLeft2 = Guid.NewGuid();

            // Step 2: seed duplicate routes + duplicate active members + left history via raw SQL.
            await using (var conn = new NpgsqlConnection(tempCsb.ConnectionString))
            {
                await conn.OpenAsync();

                async Task ExecAsync(string sql, params (string Name, object? Value)[] parameters)
                {
                    await using var cmd = conn.CreateCommand();
                    cmd.CommandText = sql;
                    foreach (var (name, val) in parameters)
                        cmd.Parameters.AddWithValue(name, val ?? DBNull.Value);
                    await cmd.ExecuteNonQueryAsync();
                }

                // Required parent rows for group_members FKs
                foreach (var (uid, uname) in new[] { (userA, "dedupe_a"), (userB, "dedupe_b"), (userC, "dedupe_c") })
                {
                    await ExecAsync(
                        "INSERT INTO users (\"Id\", \"Username\", \"CreatedAt\", \"IsDeleted\") VALUES (@id, @u, @t, false);",
                        ("id", uid), ("u", uname), ("t", t0));
                }
                await ExecAsync(
                    "INSERT INTO chat_groups (\"Id\", \"CreatedByUserId\", \"CreatedAt\", \"LastActivityAt\") VALUES (@id, @c, @t, @t);",
                    ("id", groupId), ("c", userA), ("t", t0));

                async Task InsertRoute(Guid id, Guid remoteUser, string domain, DateTimeOffset joinedAt, DateTimeOffset? leftAt) =>
                    await ExecAsync(
                        @"INSERT INTO federated_group_routes (""Id"", ""GroupId"", ""HomeServerDomain"", ""RemoteUserId"", ""RemoteServerDomain"", ""Role"", ""JoinedAt"", ""LeftAt"")
                          VALUES (@id, @g, 'home.test', @u, @d, 'member', @j, @l);",
                        ("id", id), ("g", groupId), ("u", remoteUser), ("d", domain), ("j", joinedAt), ("l", leftAt));

                // Case 1: active older MUST beat newer inactive rows
                await InsertRoute(Guid.NewGuid(), u1, "peer1.test", t0, t0);
                await InsertRoute(Guid.NewGuid(), u1, "peer1.test", t1, t1);
                await InsertRoute(routeActiveOlderWinsOverLeft, u1, "peer1.test", t0, null);
                // Case 2: active newer MUST beat active older
                await InsertRoute(Guid.NewGuid(), u2, "peer1.test", t0, null);
                await InsertRoute(routeActiveNewerWins, u2, "peer1.test", t2, null);
                // Case 3: identical JoinedAt active rows -> higher Id MUST survive
                await InsertRoute(routeTieLow, u3, "peer1.test", t1, null);
                await InsertRoute(routeTieHigh, u3, "peer1.test", t1, null);
                // Case 4: only inactive rows -> latest JoinedAt MUST survive
                await InsertRoute(Guid.NewGuid(), u4, "peer1.test", t0, t0);
                await InsertRoute(routeInactiveNewerWins, u4, "peer1.test", t1, t1);
                // Case 5: distinct domain tuple untouched
                await InsertRoute(routeDistinct, u5, "peer2.test", t0, null);

                async Task InsertMember(Guid id, Guid uid, DateTimeOffset joinedAt, DateTimeOffset? leftAt) =>
                    await ExecAsync(
                        @"INSERT INTO group_members (""Id"", ""GroupId"", ""UserId"", ""Role"", ""JoinedAt"", ""LeftAt"")
                          VALUES (@id, @g, @u, 0, @j, @l);",
                        ("id", id), ("g", groupId), ("u", uid), ("j", joinedAt), ("l", leftAt));

                // User A: 2 historical left rows + older active + newer active -> newer active + BOTH left rows survive
                await InsertMember(gmUserALeft1, userA, t0, t0.AddMinutes(5));
                await InsertMember(gmUserALeft2, userA, t1, t1.AddMinutes(5));
                await InsertMember(Guid.NewGuid(), userA, t0, null);
                await InsertMember(gmUserAActiveWinner, userA, t2, null);
                // User B: 2 active rows with identical JoinedAt -> higher Id survives
                await InsertMember(gmTieLow, userB, t1, null);
                await InsertMember(gmTieHigh, userB, t1, null);
                // User C: 2 historical left rows only -> BOTH preserved
                await InsertMember(gmUserCLeft1, userC, t0, t0.AddMinutes(10));
                await InsertMember(gmUserCLeft2, userC, t1, t1.AddMinutes(10));
            }

            // Step 3: apply 20261226213000 (PERF-38) and 20261226213500 (PERF-39).
            await migrator.MigrateAsync();

            // Step 4: verify surviving rows and live indexes.
            await using (var conn = new NpgsqlConnection(tempCsb.ConnectionString))
            {
                await conn.OpenAsync();

                async Task<HashSet<Guid>> QueryIds(string sql)
                {
                    var set = new HashSet<Guid>();
                    await using var cmd = conn.CreateCommand();
                    cmd.CommandText = sql;
                    await using var r = await cmd.ExecuteReaderAsync();
                    while (await r.ReadAsync()) set.Add(r.GetGuid(0));
                    return set;
                }

                var survivingRoutes = await QueryIds("SELECT \"Id\" FROM federated_group_routes;");
                Assert.Equal(
                    new HashSet<Guid> { routeActiveOlderWinsOverLeft, routeActiveNewerWins, routeTieHigh, routeInactiveNewerWins, routeDistinct },
                    survivingRoutes);

                var survivingMembers = await QueryIds("SELECT \"Id\" FROM group_members;");
                Assert.Equal(
                    new HashSet<Guid> { gmUserALeft1, gmUserALeft2, gmUserAActiveWinner, gmTieHigh, gmUserCLeft1, gmUserCLeft2 },
                    survivingMembers);

                async Task<List<(string Name, string Def)>> QueryIndexes(string table)
                {
                    var list = new List<(string, string)>();
                    await using var cmd = conn.CreateCommand();
                    cmd.CommandText = $"SELECT indexname, indexdef FROM pg_indexes WHERE tablename = '{table}' ORDER BY indexname;";
                    await using var r = await cmd.ExecuteReaderAsync();
                    while (await r.ReadAsync()) list.Add((r.GetString(0), r.GetString(1)));
                    return list;
                }

                var routeIdx = await QueryIndexes("federated_group_routes");
                Assert.DoesNotContain(routeIdx, i => i.Name == "IX_federated_group_routes_GroupId");
                Assert.Contains(routeIdx, i =>
                    i.Def.Contains("UNIQUE INDEX", StringComparison.OrdinalIgnoreCase) &&
                    i.Def.Contains("GroupId") &&
                    i.Def.Contains("RemoteUserId") &&
                    i.Def.Contains("RemoteServerDomain"));

                var memberIdx = await QueryIndexes("group_members");
                Assert.Contains(memberIdx, i =>
                    i.Name == "IX_group_members_GroupId_UserId" &&
                    i.Def.Contains("UNIQUE INDEX", StringComparison.OrdinalIgnoreCase) &&
                    i.Def.Contains("LeftAt") &&
                    i.Def.Contains("IS NULL", StringComparison.OrdinalIgnoreCase));
            }
        }
        finally
        {
            await using var adminConn = new NpgsqlConnection(adminCsb.ConnectionString);
            await adminConn.OpenAsync();
            await using var drop = adminConn.CreateCommand();
            drop.CommandText = $"DROP DATABASE IF EXISTS \"{tempDb}\" WITH (FORCE);";
            await drop.ExecuteNonQueryAsync();
        }
    }
}
