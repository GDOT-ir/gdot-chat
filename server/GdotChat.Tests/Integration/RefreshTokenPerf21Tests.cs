using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Npgsql;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-21: real-PostgreSQL coverage for unique refresh_tokens.TokenHash, filtered
/// IX_refresh_tokens_DeviceId_Active index, duplicate-safe migration guard, single-statement
/// ExecuteUpdateAsync bulk revoke, tracked-entity consistency, reuse detection, logout,
/// and concurrent refresh races.
/// </summary>
[Collection("Integration")]
public sealed class RefreshTokenPerf21Tests
{
    private const string PrevMigration = "20261225093308_DropDeviceRegistrationIdUniqueIndex";
    private const string Perf21Migration = "20261225190558_HardenRefreshTokenIndexes";

    private readonly GdotChatWebApplicationFactory _factory;

    public RefreshTokenPerf21Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static string UniqueHash() =>
        Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    private static AppDbContext CreateLoggingContext(AsyncServiceScope scope, List<string> sql)
    {
        var baseOptions = scope.ServiceProvider.GetRequiredService<DbContextOptions<AppDbContext>>();
        var options = new DbContextOptionsBuilder<AppDbContext>(baseOptions)
            .LogTo(msg => { lock (sql) sql.Add(msg); },
                [RelationalEventId.CommandExecuted],
                LogLevel.Information)
            .Options;
        return new AppDbContext(options);
    }

    private static async Task<(Guid UserId, Guid DeviceId)> SeedUserAndDeviceAsync(AppDbContext db)
    {
        var user = new User
        {
            Id = Guid.NewGuid(),
            Username = "perf21_" + Guid.NewGuid().ToString("N")[..10],
            CreatedAt = DateTimeOffset.UtcNow,
        };
        var device = new Device
        {
            Id = Guid.NewGuid(),
            UserId = user.Id,
            RegistrationId = Random.Shared.Next(1, 100_000),
            IdentityKeyPublic = RandomNumberGenerator.GetBytes(33),
            Name = "perf21-device",
            State = DeviceState.Active,
            CreatedAt = DateTimeOffset.UtcNow,
            LastSeenAt = DateTimeOffset.UtcNow,
        };
        db.Users.Add(user);
        db.Devices.Add(device);
        await db.SaveChangesAsync();
        return (user.Id, device.Id);
    }

    [Fact]
    public async Task Migration_CreatesUniqueTokenHashIndex_AndFilteredActiveDeviceIndex()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var conn = db.Database.GetDbConnection();
        if (conn.State != System.Data.ConnectionState.Open)
            await conn.OpenAsync();

        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT indexname, indexdef
            FROM pg_indexes
            WHERE schemaname = 'public' AND tablename = 'refresh_tokens'
            ORDER BY indexname
            """;

        var indexes = new Dictionary<string, string>(StringComparer.Ordinal);
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync())
            indexes[reader.GetString(0)] = reader.GetString(1);

        Assert.True(indexes.TryGetValue("IX_refresh_tokens_TokenHash", out var hashDef),
            "Missing IX_refresh_tokens_TokenHash");
        Assert.Contains("UNIQUE INDEX", hashDef, StringComparison.OrdinalIgnoreCase);

        Assert.True(indexes.TryGetValue("IX_refresh_tokens_DeviceId", out var devDef),
            "Missing non-filtered IX_refresh_tokens_DeviceId FK index");
        Assert.DoesNotContain("WHERE", devDef, StringComparison.OrdinalIgnoreCase);

        Assert.True(indexes.TryGetValue("IX_refresh_tokens_DeviceId_Active", out var activeDef),
            "Missing filtered IX_refresh_tokens_DeviceId_Active");
        Assert.Contains("WHERE", activeDef, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("RevokedAt", activeDef, StringComparison.Ordinal);
        Assert.Contains("IS NULL", activeDef, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task UniqueIndex_RejectsDuplicateTokenHashInsert()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var (_, deviceId) = await SeedUserAndDeviceAsync(db);
        var dupHash = UniqueHash();

        db.RefreshTokens.Add(new RefreshToken
        {
            Id = Guid.NewGuid(),
            DeviceId = deviceId,
            TokenHash = dupHash,
            ExpiresAt = DateTimeOffset.UtcNow.AddDays(7),
        });
        await db.SaveChangesAsync();

        db.RefreshTokens.Add(new RefreshToken
        {
            Id = Guid.NewGuid(),
            DeviceId = deviceId,
            TokenHash = dupHash,
            ExpiresAt = DateTimeOffset.UtcNow.AddDays(7),
        });

        var ex = await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
        var pg = Assert.IsType<PostgresException>(ex.InnerException);
        Assert.Equal(PostgresErrorCodes.UniqueViolation, pg.SqlState);
    }

    [Fact]
    public async Task Migration_AbortsSafelyOnDuplicates_AndSucceedsAfterDedup()
    {
        string baseConnStr;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            baseConnStr = scope.ServiceProvider.GetRequiredService<AppDbContext>()
                .Database.GetConnectionString()!;
        }

        var adminCsb = new NpgsqlConnectionStringBuilder(baseConnStr);
        var tempDbName = "gdot_perf21_" + Guid.NewGuid().ToString("N")[..12];
        var tempCsb = new NpgsqlConnectionStringBuilder(baseConnStr) { Database = tempDbName };

        await using (var adminConn = new NpgsqlConnection(adminCsb.ConnectionString))
        {
            await adminConn.OpenAsync();
            await using var createCmd = adminConn.CreateCommand();
            createCmd.CommandText = $"CREATE DATABASE \"{tempDbName}\"";
            await createCmd.ExecuteNonQueryAsync();
        }

        try
        {
            var opts = new DbContextOptionsBuilder<AppDbContext>()
                .UseNpgsql(tempCsb.ConnectionString)
                .Options;

            await using var tempDb = new AppDbContext(opts);
            var migrator = tempDb.GetService<IMigrator>();
            await migrator.MigrateAsync(PrevMigration);

            var (_, deviceId) = await SeedUserAndDeviceAsync(tempDb);
            var dupHash = UniqueHash();
            var id1 = Guid.NewGuid();
            var id2 = Guid.NewGuid();

            tempDb.RefreshTokens.AddRange(
                new RefreshToken { Id = id1, DeviceId = deviceId, TokenHash = dupHash, ExpiresAt = DateTimeOffset.UtcNow.AddDays(7) },
                new RefreshToken { Id = id2, DeviceId = deviceId, TokenHash = dupHash, ExpiresAt = DateTimeOffset.UtcNow.AddDays(7) });
            await tempDb.SaveChangesAsync();

            var ex = await Assert.ThrowsAsync<PostgresException>(() => migrator.MigrateAsync(Perf21Migration));
            Assert.Contains("PERF-21 migration aborted", ex.Message, StringComparison.Ordinal);

            // Data must be completely intact after aborted migration.
            var remaining = await tempDb.RefreshTokens.CountAsync(t => t.TokenHash == dupHash);
            Assert.Equal(2, remaining);

            // Deduplicate and verify migration now succeeds cleanly.
            await tempDb.RefreshTokens.Where(t => t.Id == id2).ExecuteDeleteAsync();
            await migrator.MigrateAsync(Perf21Migration);

            var uniqueCheck = await tempDb.Database.SqlQueryRaw<string>(
                """
                SELECT indexdef AS "Value"
                FROM pg_indexes
                WHERE schemaname = 'public' AND tablename = 'refresh_tokens' AND indexname = 'IX_refresh_tokens_TokenHash'
                """).SingleAsync();
            Assert.Contains("UNIQUE INDEX", uniqueCheck, StringComparison.OrdinalIgnoreCase);

            var activeCheck = await tempDb.Database.SqlQueryRaw<string>(
                """
                SELECT indexdef AS "Value"
                FROM pg_indexes
                WHERE schemaname = 'public' AND tablename = 'refresh_tokens' AND indexname = 'IX_refresh_tokens_DeviceId_Active'
                """).SingleAsync();
            Assert.Contains("RevokedAt", activeCheck, StringComparison.Ordinal);
        }
        finally
        {
            NpgsqlConnection.ClearAllPools();
            await using var adminConn = new NpgsqlConnection(adminCsb.ConnectionString);
            await adminConn.OpenAsync();
            await using (var killCmd = adminConn.CreateCommand())
            {
                killCmd.CommandText = $"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '{tempDbName}' AND pid <> pg_backend_pid()";
                await killCmd.ExecuteNonQueryAsync();
            }
            await using (var dropCmd = adminConn.CreateCommand())
            {
                dropCmd.CommandText = $"DROP DATABASE IF EXISTS \"{tempDbName}\"";
                await dropCmd.ExecuteNonQueryAsync();
            }
        }
    }

    [Fact]
    public async Task ReuseDetection_UsesSingleBulkUpdate_AndRevokesAllActiveTokens_WithTrackedSiblingSafe()
    {
        using var client = _factory.CreateClient();
        var auth = await client.RegisterAsync();

        var first = await client.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth.RefreshToken));
        first.EnsureSuccessStatusCode();
        var rotated = (await first.Content.ReadFromJsonAsync<AuthResultDto>())!;

        var sql = new List<string>();
        await using var scope = _factory.Services.CreateAsyncScope();
        await using var db = CreateLoggingContext(scope, sql);

        var jwt = scope.ServiceProvider.GetRequiredService<IJwtTokenService>();
        var protector = scope.ServiceProvider.GetRequiredService<IRefreshSuccessorProtector>();
        var jwtOpts = scope.ServiceProvider.GetRequiredService<IOptions<JwtOptions>>();
        var connTerm = scope.ServiceProvider.GetRequiredService<IDeviceConnectionTerminator>();
        var idOpts = scope.ServiceProvider.GetRequiredService<IOptions<IdentityOptions>>();
        var limiter = scope.ServiceProvider.GetRequiredService<ILoginChallengeRateLimiter>();

        // Age the old rotated token past the reuse-theft grace window.
        var oldHash = jwt.HashRefreshToken(auth.RefreshToken);
        await db.RefreshTokens
            .Where(t => t.TokenHash == oldHash)
            .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, DateTimeOffset.UtcNow.AddSeconds(-30)));

        // Pre-seed and TRACK an active sibling token in the same DbContext before RefreshAsync runs.
        // If RevokeAllActiveForDeviceAsync fails to sync tracked entities, SaveChangesAsync could
        // overwrite RevokedAt back to null!
        var activeHash = jwt.HashRefreshToken(rotated.RefreshToken);
        var trackedActive = await db.RefreshTokens.AsTracking().SingleAsync(t => t.TokenHash == activeHash);
        Assert.Null(trackedActive.RevokedAt);

        var extraActive = new RefreshToken
        {
            Id = Guid.NewGuid(),
            DeviceId = auth.DeviceId,
            TokenHash = UniqueHash(),
            ExpiresAt = DateTimeOffset.UtcNow.AddDays(7),
            SuccessorCiphertext = "should-clear",
        };
        db.RefreshTokens.Add(extraActive);
        await db.SaveChangesAsync();

        sql.Clear();
        var svc = new AuthService(db, jwt, protector, jwtOpts, connTerm, idOpts, limiter);
        await Assert.ThrowsAsync<RefreshTokenReuseException>(() => svc.RefreshAsync(auth.RefreshToken));

        // Tracked entities must reflect the bulk revoke in memory AND a subsequent SaveChangesAsync must not undo it.
        Assert.NotNull(trackedActive.RevokedAt);
        Assert.Null(trackedActive.SuccessorCiphertext);
        Assert.NotNull(extraActive.RevokedAt);
        Assert.Null(extraActive.SuccessorCiphertext);
        await db.SaveChangesAsync();

        // Confirm DB has ZERO active tokens left for this device.
        await using var verifyScope = _factory.Services.CreateAsyncScope();
        var verifyDb = verifyScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var activeLeft = await verifyDb.RefreshTokens
            .CountAsync(t => t.DeviceId == auth.DeviceId && t.RevokedAt == null);
        Assert.Equal(0, activeLeft);

        var cipherLeft = await verifyDb.RefreshTokens
            .CountAsync(t => t.DeviceId == auth.DeviceId && t.SuccessorCiphertext != null);
        Assert.Equal(0, cipherLeft);

        // Confirm bulk UPDATE used ExecuteUpdateAsync (single set-based UPDATE with RevokedAt IS NULL filter).
        Assert.Contains(sql, cmd =>
            cmd.Contains("UPDATE refresh_tokens", StringComparison.OrdinalIgnoreCase)
            && cmd.Contains("\"RevokedAt\" IS NULL", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task LogoutDevice_RevokesWholeFamily_AndLeavesOtherUserTokensActive()
    {
        using var client = _factory.CreateClient();
        var userA = await client.RegisterAsync();
        var userB = await client.RegisterAsync();

        var rotA = await client.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(userA.RefreshToken));
        rotA.EnsureSuccessStatusCode();
        var authA2 = (await rotA.Content.ReadFromJsonAsync<AuthResultDto>())!;

        using var authedA = _factory.CreateClient();
        authedA.DefaultRequestHeaders.Authorization =
            new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", authA2.AccessToken);
        var logoutResp = await authedA.PostAsync("/v1/auth/logout", null);
        Assert.Equal(HttpStatusCode.NoContent, logoutResp.StatusCode);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(0, await db.RefreshTokens.CountAsync(t => t.DeviceId == userA.DeviceId && t.RevokedAt == null));
        Assert.Equal(1, await db.RefreshTokens.CountAsync(t => t.DeviceId == userB.DeviceId && t.RevokedAt == null));

        // User B can still refresh.
        var rotB = await client.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(userB.RefreshToken));
        Assert.Equal(HttpStatusCode.OK, rotB.StatusCode);
    }

    [Fact]
    public async Task ConcurrentRefreshRace_SingleActiveToken_IdenticalSuccessorPair()
    {
        using var client = _factory.CreateClient();
        var auth = await client.RegisterAsync();

        var tasks = Enumerable.Range(0, 10)
            .Select(_ => client.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth.RefreshToken)))
            .ToArray();
        var responses = await Task.WhenAll(tasks);

        var ok = responses.Where(r => r.IsSuccessStatusCode).ToList();
        Assert.NotEmpty(ok);
        var bodies = new List<AuthResultDto>();
        foreach (var r in ok)
            bodies.Add((await r.Content.ReadFromJsonAsync<AuthResultDto>())!);

        Assert.Single(bodies.Select(b => b.RefreshToken).Distinct());
        Assert.Single(bodies.Select(b => b.AccessToken).Distinct());

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var active = await db.RefreshTokens.CountAsync(t => t.DeviceId == auth.DeviceId && t.RevokedAt == null);
        Assert.Equal(1, active);
    }
}
