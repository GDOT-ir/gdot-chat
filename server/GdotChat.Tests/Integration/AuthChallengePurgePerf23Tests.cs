using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-23: proves POST /v1/auth/challenge no longer deletes expired auth_challenges inline,
/// AuthStatePurgeService deletes expired challenges in bounded batches (<=1000) across >2500 rows,
/// VerifyChallengeAsync rejects expired unpurged challenges, and AuthService never deletes challenges.
/// </summary>
[Collection("Integration")]
public sealed class AuthChallengePurgePerf23Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public AuthChallengePurgePerf23Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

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

    private static AuthChallenge MakeChallenge(Guid deviceId, DateTimeOffset expiresAt) => new()
    {
        Id = Guid.NewGuid(),
        DeviceId = deviceId,
        NonceHash = RandomNumberGenerator.GetBytes(32),
        IssuedAt = expiresAt.AddMinutes(-2),
        ExpiresAt = expiresAt,
    };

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
    public void StaticGuard_AuthServiceDoesNotDeleteAuthChallenges_AndPurgeServiceDoes()
    {
        var root = FindRepoRoot();
        var authService = File.ReadAllText(Path.Combine(root, "server/GdotChat.Application/Services/AuthService.cs"));
        var purgeService = File.ReadAllText(Path.Combine(root, "server/GdotChat.Application/Services/AuthStatePurgeService.cs"));

        Assert.DoesNotMatch(@"Set<AuthChallenge>\(\)\.Where[\s\S]{0,200}(ExecuteDelete|Remove)", authService);
        Assert.DoesNotMatch(@"AuthChallenge[\s\S]{0,120}(ExecuteDelete|Remove)", authService);
        Assert.Matches(@"Set<AuthChallenge>\(\)[\s\S]{0,220}ExecuteDeleteAsync", purgeService);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    [InlineData(-48)]
    public void AuthStatePurgeOptions_ClampsChallengeRetentionToMinimum(int configured)
    {
        var opts = new AuthStatePurgeOptions { AuthChallengeRetentionHours = configured };
        Assert.Equal(AuthStatePurgeOptions.MinAuthChallengeRetentionHours, opts.EffectiveAuthChallengeRetentionHours);
        Assert.Equal(1, new AuthStatePurgeOptions().AuthChallengeRetentionHours);
    }

    [Fact]
    public async Task CreateChallenge_IssuesNoDeleteSql_AndLeavesExpiredChallengesIntact()
    {
        var deviceId = Guid.NewGuid();
        var expired = MakeChallenge(deviceId, DateTimeOffset.UtcNow.AddHours(-5));

        var sql = new List<string>();
        await using var scope = _factory.Services.CreateAsyncScope();
        await using var db = CreateLoggingContext(scope, sql);
        db.AuthChallenges.Add(expired);
        await db.SaveChangesAsync();

        try
        {
            sql.Clear();
            var svc = new AuthService(
                db,
                scope.ServiceProvider.GetRequiredService<IJwtTokenService>(),
                scope.ServiceProvider.GetRequiredService<IRefreshSuccessorProtector>(),
                scope.ServiceProvider.GetRequiredService<IOptions<JwtOptions>>(),
                scope.ServiceProvider.GetRequiredService<IDeviceConnectionTerminator>(),
                scope.ServiceProvider.GetRequiredService<IOptions<IdentityOptions>>(),
                scope.ServiceProvider.GetRequiredService<ILoginChallengeRateLimiter>());

            var dto = await svc.CreateChallengeAsync(deviceId);
            Assert.NotEqual(Guid.Empty, dto.ChallengeId);

            Assert.DoesNotContain(sql, cmd => cmd.Contains("DELETE FROM", StringComparison.OrdinalIgnoreCase));
            Assert.True(await db.AuthChallenges.AnyAsync(c => c.Id == expired.Id),
                "CreateChallengeAsync must not delete expired auth_challenges inline.");

            // Also confirm HTTP POST /v1/auth/challenge on IdentityHost leaves the expired row intact.
            using var client = _factory.IdentityHost.CreateClient();
            var resp = await client.PostAsJsonAsync("/v1/auth/challenge", new { deviceId });
            Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
            Assert.True(await db.AuthChallenges.AsNoTracking().AnyAsync(c => c.Id == expired.Id));
        }
        finally
        {
            await db.AuthChallenges.Where(c => c.DeviceId == deviceId).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task PurgeService_DeletesOver2500ExpiredChallenges_InBoundedBatches()
    {
        var deviceId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        const int expiredOldCount = 2650;
        const int recentExpiredCount = 5;
        const int activeCount = 5;

        await using var scope = _factory.Services.CreateAsyncScope();
        var setupDb = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        var rows = new List<AuthChallenge>(expiredOldCount + recentExpiredCount + activeCount);
        for (var i = 0; i < expiredOldCount; i++)
            rows.Add(MakeChallenge(deviceId, now.AddHours(-2).AddSeconds(-i)));
        for (var i = 0; i < recentExpiredCount; i++)
            rows.Add(MakeChallenge(deviceId, now.AddMinutes(-20)));
        for (var i = 0; i < activeCount; i++)
            rows.Add(MakeChallenge(deviceId, now.AddMinutes(5)));

        setupDb.AuthChallenges.AddRange(rows);
        await setupDb.SaveChangesAsync();

        try
        {
            var sql = new List<string>();
            await using var loggingDb = CreateLoggingContext(scope, sql);
            var svc = new AuthStatePurgeService(
                loggingDb,
                Options.Create(new AuthStatePurgeOptions { BatchSize = 1000, AuthChallengeRetentionHours = 1 }),
                NullLogger<AuthStatePurgeService>.Instance);

            var result = await svc.PurgeExpiredAsync();
            Assert.True(result.AuthChallengesDeleted >= expiredOldCount);

            var challengeDeletes = sql
                .Where(c => c.Contains("DELETE FROM auth_challenges", StringComparison.OrdinalIgnoreCase))
                .ToList();
            Assert.True(challengeDeletes.Count >= 3,
                $"Expected >= 3 batched DELETE statements for {expiredOldCount} rows, got {challengeDeletes.Count}");
            Assert.All(challengeDeletes, cmd =>
                Assert.Contains("LIMIT", cmd, StringComparison.OrdinalIgnoreCase));

            var remainingForDevice = await setupDb.AuthChallenges
                .AsNoTracking()
                .CountAsync(c => c.DeviceId == deviceId);
            Assert.Equal(recentExpiredCount + activeCount, remainingForDevice);
        }
        finally
        {
            await setupDb.AuthChallenges.Where(c => c.DeviceId == deviceId).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task VerifyChallenge_RejectsExpiredUnpurgedChallenge()
    {
        var host = _factory.IdentityHost;
        var (acct, phone) = await IdentityApi.RegisterAsync(host);
        using var _ = acct;
        using var client = host.CreateClient();

        var ch = await ChallengeKit.ChallengeAsync(client, phone.Id);
        var signed = ChallengeKit.Signed(ch, phone.Id, phone, phone);

        // Expire the challenge in the DB without deleting it (simulating waiting for the hourly purge).
        await using (var scope = host.Services.CreateAsyncScope())
        {
            var db = IdentityApi.Db(scope);
            await db.AuthChallenges
                .Where(c => c.Id == ch.ChallengeId)
                .ExecuteUpdateAsync(s => s.SetProperty(c => c.ExpiresAt, DateTimeOffset.UtcNow.AddSeconds(-5)));
        }

        var resp = await ChallengeKit.VerifyAsync(client, signed);
        Assert.Equal(HttpStatusCode.Unauthorized, resp.StatusCode);

        await using (var scope = host.Services.CreateAsyncScope())
        {
            var db = IdentityApi.Db(scope);
            var row = await db.AuthChallenges.AsNoTracking().SingleAsync(c => c.Id == ch.ChallengeId);
            Assert.Null(row.ConsumedAt);
        }
    }
}
