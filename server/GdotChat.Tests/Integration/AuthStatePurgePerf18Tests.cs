using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Background;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-18: integration tests against real PostgreSQL covering the refresh_tokens.ExpiresAt
/// index, retention-based purging of refresh_tokens (ExpiresAt ONLY, never RevokedAt) and
/// link_sessions (all states), preservation of refresh-token reuse/theft detection after purge,
/// SQL batching across >1000 rows, option clamping minimums, and worker exception resilience.
/// </summary>
[Collection("Integration")]
public sealed class AuthStatePurgePerf18Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public AuthStatePurgePerf18Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static string UniqueHash() =>
        Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    private static LinkSession MakeLinkSession(
        Guid id,
        DateTimeOffset expiresAt,
        bool approved,
        bool consumed)
    {
        var createdAt = expiresAt.AddMinutes(-5);
        return new LinkSession
        {
            Id = id,
            SecretHash = RandomNumberGenerator.GetBytes(32),
            NewDeviceId = Guid.NewGuid(),
            RegistrationId = 1,
            IdentityKey = RandomNumberGenerator.GetBytes(33),
            DskPublic = RandomNumberGenerator.GetBytes(65),
            HardwareLevel = 1,
            EphemeralPublic = RandomNumberGenerator.GetBytes(32),
            BundleJson = "{}",
            CreatedAt = createdAt,
            ExpiresAt = expiresAt,
            ApprovedUserId = approved ? Guid.NewGuid() : null,
            ApprovedAt = approved ? createdAt.AddMinutes(1) : null,
            ApprovalCiphertext = approved ? [1, 2, 3, 4] : null,
            ConsumedAt = consumed ? createdAt.AddMinutes(2) : null,
        };
    }

    private static AppDbContext CreateLoggingContext(AsyncServiceScope scope, List<string> sql)
    {
        var baseOptions = scope.ServiceProvider.GetRequiredService<DbContextOptions<AppDbContext>>();
        var options = new DbContextOptionsBuilder<AppDbContext>(baseOptions)
            .LogTo(msg => { lock (sql) sql.Add(ExtractSql(msg)); },
                [Microsoft.EntityFrameworkCore.Diagnostics.RelationalEventId.CommandExecuted],
                LogLevel.Information)
            .Options;
        return new AppDbContext(options);
    }

    private static string ExtractSql(string msg)
    {
        var idx = msg.IndexOf(']', msg.IndexOf("CommandType", StringComparison.Ordinal));
        return idx >= 0 ? msg[(idx + 1)..].Trim() : msg;
    }

    [Fact]
    public void Worker_IsRegisteredInDi_AndDefaultOptionsBound()
    {
        var hostedServices = _factory.Services.GetServices<IHostedService>().ToList();
        Assert.Contains(hostedServices, s => s is AuthStatePurgeWorker);

        var opts = _factory.Services.GetRequiredService<IOptions<AuthStatePurgeOptions>>().Value;
        Assert.Equal(7, opts.RefreshTokenRetentionDays);
        Assert.Equal(24, opts.LinkSessionRetentionHours);
        Assert.Equal(60, opts.IntervalMinutes);
        Assert.Equal(1000, opts.BatchSize);
    }

    [Fact]
    public async Task Migration_CreatesRefreshTokenExpiresAtIndex()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        var indexes = await db.Database
            .SqlQueryRaw<string>(
                """
                SELECT indexname AS "Value"
                FROM pg_indexes
                WHERE tablename = 'refresh_tokens'
                """)
            .ToListAsync();

        Assert.Contains("IX_refresh_tokens_ExpiresAt", indexes);
    }

    [Fact]
    public async Task Purge_RefreshTokens_UsesExpiresAtOnly_NeverRevokedAt()
    {
        var client = _factory.CreateClient();
        var auth = await client.RegisterAsync();
        var now = DateTimeOffset.UtcNow;

        var activeId = Guid.NewGuid();
        var revokedUnexpiredId = Guid.NewGuid();
        var expiredWithinRetentionRevokedId = Guid.NewGuid();
        var expiredWithinRetentionUnrevokedId = Guid.NewGuid();
        var expiredPastRetentionRevokedId = Guid.NewGuid();
        var expiredPastRetentionUnrevokedId = Guid.NewGuid();
        var allIds = new[]
        {
            activeId,
            revokedUnexpiredId,
            expiredWithinRetentionRevokedId,
            expiredWithinRetentionUnrevokedId,
            expiredPastRetentionRevokedId,
            expiredPastRetentionUnrevokedId,
        };

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.RefreshTokens.AddRange(
                new RefreshToken { Id = activeId, DeviceId = auth.DeviceId, TokenHash = UniqueHash(), ExpiresAt = now.AddDays(30) },
                new RefreshToken { Id = revokedUnexpiredId, DeviceId = auth.DeviceId, TokenHash = UniqueHash(), ExpiresAt = now.AddDays(20), RevokedAt = now.AddDays(-10) },
                new RefreshToken { Id = expiredWithinRetentionRevokedId, DeviceId = auth.DeviceId, TokenHash = UniqueHash(), ExpiresAt = now.AddDays(-2), RevokedAt = now.AddDays(-12) },
                new RefreshToken { Id = expiredWithinRetentionUnrevokedId, DeviceId = auth.DeviceId, TokenHash = UniqueHash(), ExpiresAt = now.AddDays(-6), RevokedAt = null },
                new RefreshToken { Id = expiredPastRetentionRevokedId, DeviceId = auth.DeviceId, TokenHash = UniqueHash(), ExpiresAt = now.AddDays(-8), RevokedAt = now.AddDays(-38) },
                new RefreshToken { Id = expiredPastRetentionUnrevokedId, DeviceId = auth.DeviceId, TokenHash = UniqueHash(), ExpiresAt = now.AddDays(-8), RevokedAt = null });
            await db.SaveChangesAsync();
        }

        try
        {
            await using var scope = _factory.Services.CreateAsyncScope();
            var purge = scope.ServiceProvider.GetRequiredService<IAuthStatePurgeService>();
            var result = await purge.PurgeExpiredAsync();
            Assert.True(result.RefreshTokensDeleted >= 2);

            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var remaining = await db.RefreshTokens
                .Where(t => allIds.Contains(t.Id))
                .Select(t => t.Id)
                .ToListAsync();

            Assert.Contains(activeId, remaining);
            Assert.Contains(revokedUnexpiredId, remaining);
            Assert.Contains(expiredWithinRetentionRevokedId, remaining);
            Assert.Contains(expiredWithinRetentionUnrevokedId, remaining);
            Assert.DoesNotContain(expiredPastRetentionRevokedId, remaining);
            Assert.DoesNotContain(expiredPastRetentionUnrevokedId, remaining);
        }
        finally
        {
            await using var cleanup = _factory.Services.CreateAsyncScope();
            var db = cleanup.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.RefreshTokens.Where(t => allIds.Contains(t.Id)).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task Purge_PreservesTheftDetection_ViaApiAndService()
    {
        var client = _factory.CreateClient();
        var auth1 = await client.RegisterAsync();

        // 1. Rotate T1 -> T2 via real API.
        var rotateRes = await client.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth1.RefreshToken));
        rotateRes.EnsureSuccessStatusCode();
        var auth2 = (await rotateRes.Content.ReadFromJsonAsync<AuthResultDto>())!;

        string t1Hash;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var jwt = scope.ServiceProvider.GetRequiredService<IJwtTokenService>();
            t1Hash = jwt.HashRefreshToken(auth1.RefreshToken);
            var t1 = await db.RefreshTokens.FirstAsync(t => t.TokenHash == t1Hash);
            // Move past RefreshReuseTheftGrace (5s) while keeping ExpiresAt in the future.
            t1.RevokedAt = DateTimeOffset.UtcNow.AddMinutes(-5);
            await db.SaveChangesAsync();
        }

        // 2. Run the purge. Even with minimal retention clamped from 0, T1 must stay.
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var aggressive = new AuthStatePurgeService(
                db,
                Options.Create(new AuthStatePurgeOptions
                {
                    RefreshTokenRetentionDays = 0,
                    LinkSessionRetentionHours = 0,
                }),
                NullLogger<AuthStatePurgeService>.Instance);
            await aggressive.PurgeExpiredAsync();

            Assert.True(await db.RefreshTokens.AnyAsync(t => t.TokenHash == t1Hash));
        }

        // 3. Re-present old rotated token T1 via real API -> 401 "Refresh token reuse detected"
        //    and successor T2 is revoked.
        var reuseRes = await client.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(auth1.RefreshToken));
        Assert.Equal(HttpStatusCode.Unauthorized, reuseRes.StatusCode);
        var reuseBody = await reuseRes.Content.ReadAsStringAsync();
        Assert.Contains("Refresh token reuse detected", reuseBody);

        await using (var verify = _factory.Services.CreateAsyncScope())
        {
            var db = verify.ServiceProvider.GetRequiredService<AppDbContext>();
            var activeCount = await db.RefreshTokens
                .CountAsync(t => t.DeviceId == auth1.DeviceId && t.RevokedAt == null);
            Assert.Equal(0, activeCount);
        }

        // 4. Also verify directly against AuthService that RefreshTokenReuseException is thrown
        //    after purge runs on a second independent account.
        var authB1 = await client.RegisterAsync();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var authSvc = scope.ServiceProvider.GetRequiredService<IAuthService>();
            var jwt = scope.ServiceProvider.GetRequiredService<IJwtTokenService>();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var purge = scope.ServiceProvider.GetRequiredService<IAuthStatePurgeService>();

            var authB2 = await authSvc.RefreshAsync(authB1.RefreshToken);
            var b1Hash = jwt.HashRefreshToken(authB1.RefreshToken);
            var b1Row = await db.RefreshTokens.FirstAsync(t => t.TokenHash == b1Hash);
            b1Row.RevokedAt = DateTimeOffset.UtcNow.AddMinutes(-5);
            await db.SaveChangesAsync();

            await purge.PurgeExpiredAsync();

            await Assert.ThrowsAsync<RefreshTokenReuseException>(() => authSvc.RefreshAsync(authB1.RefreshToken));
            var b2Hash = jwt.HashRefreshToken(authB2.RefreshToken);
            var b2Row = await db.RefreshTokens.AsNoTracking().FirstAsync(t => t.TokenHash == b2Hash);
            Assert.NotNull(b2Row.RevokedAt);
        }
    }

    [Fact]
    public async Task Purge_LinkSessions_DeletesAllStatesPastRetention_KeepsValidAndRecentExpired()
    {
        var now = DateTimeOffset.UtcNow;

        var pendingValid = MakeLinkSession(Guid.NewGuid(), now.AddMinutes(10), approved: false, consumed: false);
        var approvedValid = MakeLinkSession(Guid.NewGuid(), now.AddMinutes(10), approved: true, consumed: false);
        var consumedValid = MakeLinkSession(Guid.NewGuid(), now.AddMinutes(10), approved: true, consumed: true);

        var pendingRecentExp = MakeLinkSession(Guid.NewGuid(), now.AddHours(-12), approved: false, consumed: false);
        var approvedRecentExp = MakeLinkSession(Guid.NewGuid(), now.AddHours(-12), approved: true, consumed: false);
        var consumedRecentExp = MakeLinkSession(Guid.NewGuid(), now.AddHours(-12), approved: true, consumed: true);

        var pendingOldExp = MakeLinkSession(Guid.NewGuid(), now.AddHours(-25), approved: false, consumed: false);
        var approvedOldExp = MakeLinkSession(Guid.NewGuid(), now.AddHours(-25), approved: true, consumed: false);
        var consumedOldExp = MakeLinkSession(Guid.NewGuid(), now.AddHours(-25), approved: true, consumed: true);

        var allSessions = new[]
        {
            pendingValid, approvedValid, consumedValid,
            pendingRecentExp, approvedRecentExp, consumedRecentExp,
            pendingOldExp, approvedOldExp, consumedOldExp,
        };
        var allIds = allSessions.Select(s => s.Id).ToArray();

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.LinkSessions.AddRange(allSessions);
            await db.SaveChangesAsync();
        }

        try
        {
            await using var scope = _factory.Services.CreateAsyncScope();
            var purge = scope.ServiceProvider.GetRequiredService<IAuthStatePurgeService>();
            var result = await purge.PurgeExpiredAsync();
            Assert.True(result.LinkSessionsDeleted >= 3);

            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var remaining = await db.LinkSessions
                .Where(s => allIds.Contains(s.Id))
                .Select(s => s.Id)
                .ToListAsync();

            Assert.Contains(pendingValid.Id, remaining);
            Assert.Contains(approvedValid.Id, remaining);
            Assert.Contains(consumedValid.Id, remaining);
            Assert.Contains(pendingRecentExp.Id, remaining);
            Assert.Contains(approvedRecentExp.Id, remaining);
            Assert.Contains(consumedRecentExp.Id, remaining);

            Assert.DoesNotContain(pendingOldExp.Id, remaining);
            Assert.DoesNotContain(approvedOldExp.Id, remaining);
            Assert.DoesNotContain(consumedOldExp.Id, remaining);
        }
        finally
        {
            await using var cleanup = _factory.Services.CreateAsyncScope();
            var db = cleanup.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.LinkSessions.Where(s => allIds.Contains(s.Id)).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task Purge_LinkSessions_UsesIdentityClock_WithoutShiftingRefreshTokenClock()
    {
        var client = _factory.CreateClient();
        var auth = await client.RegisterAsync();
        var now = DateTimeOffset.UtcNow;

        var sessionId = Guid.NewGuid();
        var recentExpiredTokenId = Guid.NewGuid();

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            // Expires in 1h: real clock says NOT expired; shifted IdentityClock (+48h) says expired past 24h retention.
            db.LinkSessions.Add(MakeLinkSession(sessionId, now.AddHours(1), approved: false, consumed: false));
            // Expires in 1h: real clock says NOT expired; if IdentityClock leaked into refresh purge, +48h would still be < 7d,
            // so use a refresh token expired 2 days ago (real clock: kept under 7d retention; +10d IdentityClock: would be deleted!).
            db.RefreshTokens.Add(new RefreshToken
            {
                Id = recentExpiredTokenId,
                DeviceId = auth.DeviceId,
                TokenHash = UniqueHash(),
                ExpiresAt = now.AddDays(-2),
            });
            await db.SaveChangesAsync();
        }

        try
        {
            var shiftedClock = new IdentityClock();
            shiftedClock.SetOffset((long)TimeSpan.FromDays(10).TotalMilliseconds);

            await using var scope = _factory.Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var svc = new AuthStatePurgeService(
                db,
                Options.Create(new AuthStatePurgeOptions()),
                NullLogger<AuthStatePurgeService>.Instance,
                clock: shiftedClock);

            await svc.PurgeExpiredAsync();

            Assert.False(await db.LinkSessions.AnyAsync(s => s.Id == sessionId));
            Assert.True(await db.RefreshTokens.AnyAsync(t => t.Id == recentExpiredTokenId));
        }
        finally
        {
            await using var cleanup = _factory.Services.CreateAsyncScope();
            var db = cleanup.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.LinkSessions.Where(s => s.Id == sessionId).ExecuteDeleteAsync();
            await db.RefreshTokens.Where(t => t.Id == recentExpiredTokenId).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task Purge_BatchesAcrossMoreThan1000Rows()
    {
        const int expiredRefreshCount = 2350;
        const int expiredLinkCount = 1250;

        var client = _factory.CreateClient();
        var auth = await client.RegisterAsync();
        var now = DateTimeOffset.UtcNow;
        var oldRefreshExpiry = now.AddDays(-10);
        var oldLinkExpiry = now.AddHours(-30);
        var validRefreshId = Guid.NewGuid();
        var validLinkId = Guid.NewGuid();

        await using (var seedScope = _factory.Services.CreateAsyncScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<AppDbContext>();

            // Fast bulk SQL seeding using generate_series (no per-row round trips).
            await db.Database.ExecuteSqlAsync($"""
                INSERT INTO refresh_tokens ("Id", "DeviceId", "TokenHash", "ExpiresAt")
                SELECT gen_random_uuid(), {auth.DeviceId}, md5(g::text) || md5((g + 1000000)::text), {oldRefreshExpiry}
                FROM generate_series(1, {expiredRefreshCount}) AS g
                """);

            await db.Database.ExecuteSqlAsync($"""
                INSERT INTO link_sessions (
                    "Id", "SecretHash", "NewDeviceId", "RegistrationId",
                    "IdentityKey", "DskPublic", "HardwareLevel", "EphemeralPublic",
                    "BundleJson", "CreatedAt", "ExpiresAt"
                )
                SELECT
                    gen_random_uuid(),
                    decode(md5(g::text) || md5((g + 2000000)::text), 'hex'),
                    gen_random_uuid(),
                    1,
                    decode(repeat('01', 33), 'hex'),
                    decode(repeat('02', 65), 'hex'),
                    1,
                    decode(repeat('03', 32), 'hex'),
                    {"{}"},
                    {oldLinkExpiry.AddMinutes(-5)},
                    {oldLinkExpiry}
                FROM generate_series(1, {expiredLinkCount}) AS g
                """);

            db.RefreshTokens.Add(new RefreshToken
            {
                Id = validRefreshId,
                DeviceId = auth.DeviceId,
                TokenHash = UniqueHash(),
                ExpiresAt = now.AddDays(30),
            });
            db.LinkSessions.Add(MakeLinkSession(validLinkId, now.AddMinutes(10), approved: false, consumed: false));
            await db.SaveChangesAsync();
        }

        try
        {
            var sqlLog = new List<string>();
            await using var scope = _factory.Services.CreateAsyncScope();
            await using var loggingDb = CreateLoggingContext(scope, sqlLog);

            var svc = new AuthStatePurgeService(
                loggingDb,
                Options.Create(new AuthStatePurgeOptions { BatchSize = 1000 }),
                NullLogger<AuthStatePurgeService>.Instance);

            var result = await svc.PurgeExpiredAsync();

            Assert.Equal(expiredRefreshCount, result.RefreshTokensDeleted);
            Assert.Equal(expiredLinkCount, result.LinkSessionsDeleted);

            List<string> deletes;
            lock (sqlLog)
                deletes = sqlLog.Where(s => s.StartsWith("DELETE FROM", StringComparison.OrdinalIgnoreCase)).ToList();

            var refreshDeletes = deletes.Count(s => s.Contains("refresh_tokens", StringComparison.OrdinalIgnoreCase));
            var linkDeletes = deletes.Count(s => s.Contains("link_sessions", StringComparison.OrdinalIgnoreCase));
            Assert.True(refreshDeletes >= 3, $"Expected >= 3 refresh_tokens DELETE batches, got {refreshDeletes}");
            Assert.True(linkDeletes >= 2, $"Expected >= 2 link_sessions DELETE batches, got {linkDeletes}");

            Assert.True(await loggingDb.RefreshTokens.AnyAsync(t => t.Id == validRefreshId));
            Assert.True(await loggingDb.LinkSessions.AnyAsync(s => s.Id == validLinkId));
            Assert.Equal(0, await loggingDb.RefreshTokens.CountAsync(t => t.DeviceId == auth.DeviceId && t.ExpiresAt <= oldRefreshExpiry));
            Assert.Equal(0, await loggingDb.LinkSessions.CountAsync(s => s.ExpiresAt <= oldLinkExpiry));
        }
        finally
        {
            await using var cleanup = _factory.Services.CreateAsyncScope();
            var db = cleanup.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.RefreshTokens.Where(t => t.DeviceId == auth.DeviceId && t.ExpiresAt <= oldRefreshExpiry).ExecuteDeleteAsync();
            await db.RefreshTokens.Where(t => t.Id == validRefreshId).ExecuteDeleteAsync();
            await db.LinkSessions.Where(s => s.ExpiresAt <= oldLinkExpiry).ExecuteDeleteAsync();
            await db.LinkSessions.Where(s => s.Id == validLinkId).ExecuteDeleteAsync();
        }
    }

    [Theory]
    [InlineData(0, 1)]
    [InlineData(-1, 1)]
    [InlineData(-365, 1)]
    [InlineData(1, 1)]
    [InlineData(14, 14)]
    public void Options_ClampRefreshTokenRetentionDays(int configured, int expected)
    {
        var opts = new AuthStatePurgeOptions { RefreshTokenRetentionDays = configured };
        Assert.Equal(expected, opts.EffectiveRefreshTokenRetentionDays);
    }

    [Theory]
    [InlineData(0, 1)]
    [InlineData(-1, 1)]
    [InlineData(-100, 1)]
    [InlineData(1, 1)]
    [InlineData(48, 48)]
    public void Options_ClampLinkSessionRetentionHours(int configured, int expected)
    {
        var opts = new AuthStatePurgeOptions { LinkSessionRetentionHours = configured };
        Assert.Equal(expected, opts.EffectiveLinkSessionRetentionHours);
    }

    [Theory]
    [InlineData(0, 5)]
    [InlineData(-10, 5)]
    [InlineData(4, 5)]
    [InlineData(5, 5)]
    [InlineData(120, 120)]
    public void Options_ClampIntervalMinutes(int configured, int expected)
    {
        var opts = new AuthStatePurgeOptions { IntervalMinutes = configured };
        Assert.Equal(expected, opts.EffectiveIntervalMinutes);
    }

    [Theory]
    [InlineData(0, 1000)]
    [InlineData(-5, 1000)]
    [InlineData(250, 250)]
    public void Options_ClampBatchSize(int configured, int expected)
    {
        var opts = new AuthStatePurgeOptions { BatchSize = configured };
        Assert.Equal(expected, opts.EffectiveBatchSize);
    }

    [Fact]
    public async Task Purge_ZeroAndNegativeRetention_StillProtectRecentExpiredAndUnexpiredRows()
    {
        var client = _factory.CreateClient();
        var auth = await client.RegisterAsync();
        var now = DateTimeOffset.UtcNow;

        var justExpiredRefreshId = Guid.NewGuid();
        var oldExpiredRefreshId = Guid.NewGuid();
        var justExpiredLinkId = Guid.NewGuid();
        var oldExpiredLinkId = Guid.NewGuid();

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.RefreshTokens.AddRange(
                new RefreshToken { Id = justExpiredRefreshId, DeviceId = auth.DeviceId, TokenHash = UniqueHash(), ExpiresAt = now.AddHours(-12) },
                new RefreshToken { Id = oldExpiredRefreshId, DeviceId = auth.DeviceId, TokenHash = UniqueHash(), ExpiresAt = now.AddHours(-25) });
            db.LinkSessions.AddRange(
                MakeLinkSession(justExpiredLinkId, now.AddMinutes(-30), approved: false, consumed: false),
                MakeLinkSession(oldExpiredLinkId, now.AddMinutes(-70), approved: false, consumed: false));
            await db.SaveChangesAsync();
        }

        try
        {
            await using var scope = _factory.Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var svc = new AuthStatePurgeService(
                db,
                Options.Create(new AuthStatePurgeOptions
                {
                    RefreshTokenRetentionDays = -10,
                    LinkSessionRetentionHours = 0,
                }),
                NullLogger<AuthStatePurgeService>.Instance);

            await svc.PurgeExpiredAsync();

            Assert.True(await db.RefreshTokens.AnyAsync(t => t.Id == justExpiredRefreshId));
            Assert.False(await db.RefreshTokens.AnyAsync(t => t.Id == oldExpiredRefreshId));
            Assert.True(await db.LinkSessions.AnyAsync(s => s.Id == justExpiredLinkId));
            Assert.False(await db.LinkSessions.AnyAsync(s => s.Id == oldExpiredLinkId));
        }
        finally
        {
            await using var cleanup = _factory.Services.CreateAsyncScope();
            var db = cleanup.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.RefreshTokens.Where(t => t.Id == justExpiredRefreshId || t.Id == oldExpiredRefreshId).ExecuteDeleteAsync();
            await db.LinkSessions.Where(s => s.Id == justExpiredLinkId || s.Id == oldExpiredLinkId).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task Worker_SurvivesServiceException_AndContinuesWithClampedInterval()
    {
        var secondTickDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var observedIntervals = new ConcurrentQueue<TimeSpan>();
        var fakeService = new FlakyPurgeService(secondTickDone);
        var logger = new RecordingLogger<AuthStatePurgeWorker>();

        var services = new ServiceCollection();
        services.AddScoped<IAuthStatePurgeService>(_ => fakeService);
        await using var provider = services.BuildServiceProvider();

        using var cts = new CancellationTokenSource();
        var worker = new AuthStatePurgeWorker(
            provider.GetRequiredService<IServiceScopeFactory>(),
            Options.Create(new AuthStatePurgeOptions { IntervalMinutes = 0 }), // clamped to 5 min
            logger,
            (interval, ct) =>
            {
                observedIntervals.Enqueue(interval);
                return Task.CompletedTask;
            });

        await worker.StartAsync(cts.Token);
        await secondTickDone.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();
        await worker.StopAsync(CancellationToken.None);

        Assert.True(fakeService.Calls >= 2);
        Assert.Contains(logger.Errors, e => e.Contains("Auth state purge failed", StringComparison.Ordinal));
        Assert.True(observedIntervals.TryPeek(out var firstInterval));
        Assert.Equal(TimeSpan.FromMinutes(AuthStatePurgeOptions.MinIntervalMinutes), firstInterval);
    }

    private sealed class FlakyPurgeService : IAuthStatePurgeService
    {
        private readonly TaskCompletionSource _secondTickDone;
        private int _calls;

        public int Calls => Volatile.Read(ref _calls);

        public FlakyPurgeService(TaskCompletionSource secondTickDone) => _secondTickDone = secondTickDone;

        public Task<AuthStatePurgeResult> PurgeExpiredAsync(CancellationToken ct = default)
        {
            var n = Interlocked.Increment(ref _calls);
            if (n == 1)
                throw new InvalidOperationException("Simulated transient purge failure");
            _secondTickDone.TrySetResult();
            return Task.FromResult(new AuthStatePurgeResult(0, 0));
        }
    }

    private sealed class RecordingLogger<T> : ILogger<T>
    {
        public ConcurrentQueue<string> Errors { get; } = new();

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (logLevel >= LogLevel.Error)
                Errors.Enqueue(formatter(state, exception));
        }
    }
}
