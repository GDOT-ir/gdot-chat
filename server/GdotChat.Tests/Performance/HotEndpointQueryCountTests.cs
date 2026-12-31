using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit.Abstractions;

namespace GdotChat.Tests.Performance;

/// <summary>
/// Performance regression guard (Guard 1): counts SQL commands per HTTP request against real
/// PostgreSQL using SqlCommandCounterInterceptor for every hot endpoint on small (N=2) and
/// large (N=50) datasets.
///
/// Asserts two invariants per endpoint:
///   1. No N+1 scaling: largeCount <= smallCount + allowedGrowth (default 0).
///   2. Budget ceiling: max(smallCount, largeCount) <= recorded query budget.
///
/// Any known N+1 or growth exception must be explicitly allow-listed under a tracker ID with
/// strict per-tracker-ID caps via CheckAllowlistCaps.
/// </summary>
[Collection("Integration")]
public sealed class HotEndpointQueryCountTests
{
    public sealed record QueryBudget(int MaxCommands, int MaxGrowth = 0, string? AllowlistTrackerId = null, string? Note = null);

    /// <summary>
    /// Initial budgets measured on real PostgreSQL (HEAD 48555f9). Tighten when endpoints improve.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, QueryBudget> EndpointBudgets =
        new Dictionary<string, QueryBudget>(StringComparer.Ordinal)
        {
            ["POST /v1/messages"] = new(MaxCommands: 4),
            ["GET /v1/messages/pending"] = new(MaxCommands: 3),
            ["GET /v1/groups"] = new(MaxCommands: 3),
            ["GET /v1/groups/{id}/members"] = new(MaxCommands: 5),
            ["GET /v1/users/{u}/devices/{d}/prekey-bundle"] = new(MaxCommands: 9),
            ["GET /v1/accounts/me/export"] = new(MaxCommands: 10),
            ["POST /v1/auth/challenge"] = new(MaxCommands: 3),
            ["POST /v1/auth/verify"] = new(MaxCommands: 6),
            ["POST /v1/auth/refresh"] = new(MaxCommands: 6),
            ["POST /v1/attachments"] = new(MaxCommands: 6),
        };

    private static readonly IReadOnlyDictionary<string, int> AllowlistCaps =
        new Dictionary<string, int>(StringComparer.Ordinal);

    private readonly GdotChatWebApplicationFactory _factory;
    private readonly ITestOutputHelper _output;

    public HotEndpointQueryCountTests(GdotChatWebApplicationFactory factory, ITestOutputHelper output)
    {
        _factory = factory;
        _output = output;
    }

    private (WebApplicationFactory<Program> Host, SqlCommandCounterInterceptor Interceptor) CreateCountingHost()
    {
        var cs = _factory.ConnectionString;
        var interceptor = new SqlCommandCounterInterceptor();
        var host = _factory.WithWebHostBuilder(builder =>
        {
            builder.ConfigureTestServices(services =>
            {
                var descriptors = services
                    .Where(d =>
                        d.ServiceType == typeof(DbContextOptions<AppDbContext>)
                        || d.ServiceType == typeof(DbContext)
                        || d.ServiceType == typeof(AppDbContext))
                    .ToList();
                foreach (var d in descriptors) services.Remove(d);

                services.AddDbContext<AppDbContext>(options =>
                    options.UseNpgsql(cs).AddInterceptors(interceptor));
                services.AddScoped<DbContext>(sp => sp.GetRequiredService<AppDbContext>());
            });
        });
        return (host, interceptor);
    }

    public static IReadOnlyList<string> EvaluateBudget(
        string endpoint,
        int smallCount,
        int largeCount,
        QueryBudget budget)
    {
        var issues = new List<string>();
        if (smallCount <= 0 || largeCount <= 0)
            issues.Add($"{endpoint}: expected >0 SQL commands (small={smallCount}, large={largeCount}) — interceptor not wired?");
        if (largeCount > smallCount + budget.MaxGrowth)
            issues.Add($"{endpoint}: SQL count grew with N (small={smallCount}, large={largeCount}, maxGrowth={budget.MaxGrowth})");
        var peak = Math.Max(smallCount, largeCount);
        if (peak > budget.MaxCommands)
            issues.Add($"{endpoint}: peak SQL count {peak} exceeds budget {budget.MaxCommands} (small={smallCount}, large={largeCount})");
        return issues;
    }

    private static async Task<int> MeasureAsync(SqlCommandCounterInterceptor interceptor, Func<Task<HttpResponseMessage>> call)
    {
        using var scope = interceptor.BeginScope();
        using var resp = await call();
        resp.EnsureSuccessStatusCode();
        // Ensure body is completely drained (important for streamed export).
        _ = await resp.Content.ReadAsByteArrayAsync();
        return scope.Count;
    }

    private static async Task SeedPendingEnvelopesAsync(AppDbContext db, Guid recipientDeviceId, Guid senderDeviceId, int count)
    {
        var now = DateTimeOffset.UtcNow;
        db.MessageEnvelopes.AddRange(Enumerable.Range(0, count).Select(i => new MessageEnvelope
        {
            Id = Guid.NewGuid(),
            RecipientDeviceId = recipientDeviceId,
            SenderDeviceId = senderDeviceId,
            MessageType = 2,
            Ciphertext = [1, 2, (byte)(i & 0xFF)],
            CreatedAt = now.AddSeconds(-count + i),
            ExpiresAt = now.AddDays(7),
        }));
        await db.SaveChangesAsync();
    }

    private static async Task SeedGroupsAsync(AppDbContext db, Guid userId, int count)
    {
        var now = DateTimeOffset.UtcNow;
        for (var i = 0; i < count; i++)
        {
            var gid = Guid.NewGuid();
            db.ChatGroups.Add(new ChatGroup
            {
                Id = gid,
                CreatedByUserId = userId,
                CreatedAt = now.AddMinutes(-count + i),
                LastActivityAt = now.AddMinutes(-count + i),
            });
            db.GroupMembers.Add(new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = gid,
                UserId = userId,
                Role = GroupMemberRole.Admin,
                JoinedAt = now.AddMinutes(-count + i),
            });
        }
        await db.SaveChangesAsync();
    }

    private static async Task SeedGroupMembersAsync(AppDbContext db, Guid groupId, int count)
    {
        var now = DateTimeOffset.UtcNow;
        var suffix = Guid.NewGuid().ToString("N")[..6];
        for (var i = 0; i < count; i++)
        {
            var uid = Guid.NewGuid();
            db.Users.Add(new User
            {
                Id = uid,
                Username = $"gm_{suffix}_{i:D3}",
                MasterIdentityKey = RandomNumberGenerator.GetBytes(32),
                CreatedAt = now,
            });
            db.GroupMembers.Add(new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = uid,
                Role = GroupMemberRole.Member,
                JoinedAt = now.AddSeconds(i),
            });
        }
        await db.SaveChangesAsync();
    }

    private static async Task SeedRefreshTokensAsync(AppDbContext db, Guid deviceId, int count)
    {
        var now = DateTimeOffset.UtcNow;
        db.RefreshTokens.AddRange(Enumerable.Range(0, count).Select(_ => new RefreshToken
        {
            Id = Guid.NewGuid(),
            DeviceId = deviceId,
            TokenHash = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant(),
            ExpiresAt = now.AddDays(30),
            RevokedAt = now.AddMinutes(-1),
        }));
        await db.SaveChangesAsync();
    }

    private static async Task SeedAttachmentsAsync(AppDbContext db, Guid senderDeviceId, Guid recipientUserId, int count)
    {
        var now = DateTimeOffset.UtcNow;
        db.Attachments.AddRange(Enumerable.Range(0, count).Select(i => new Attachment
        {
            Id = Guid.NewGuid(),
            SenderDeviceId = senderDeviceId,
            RecipientUserId = recipientUserId,
            ChunkCount = 1,
            ChunkSizeBytes = 1024,
            PlainSizeBytes = 1024,
            Status = AttachmentStatus.Downloaded,
            CreatedAt = now.AddMinutes(-count + i),
            ExpiresAt = now.AddDays(7),
        }));
        await db.SaveChangesAsync();
    }

    private static async Task SeedOtksAsync(AppDbContext db, Guid deviceId, int startKeyId, int count)
    {
        db.OneTimePreKeys.AddRange(Enumerable.Range(0, count).Select(i => new OneTimePreKey
        {
            Id = Guid.NewGuid(),
            DeviceId = deviceId,
            KeyId = startKeyId + i,
            PublicKey = RandomNumberGenerator.GetBytes(33),
            IsConsumed = false,
        }));
        await db.SaveChangesAsync();
    }

    private static string UniqueName(string prefix) =>
        $"{prefix}_{Guid.NewGuid():N}"[..20].ToLowerInvariant();

    [Fact]
    public async Task HotEndpoints_HaveConstantQueryCount_AndMeetBudgets()
    {
        var (host, interceptor) = CreateCountingHost();
        using var _host = host;
        using var setup = host.CreateClient();
        var results = new List<(string Endpoint, int Small, int Large)>();
        var issues = new List<string>();

        void RecordAndCheck(string endpoint, int small, int large)
        {
            results.Add((endpoint, small, large));
            _output.WriteLine($"{endpoint}: N=2 -> {small} SQL commands, N=50 -> {large} SQL commands");
            var budget = EndpointBudgets[endpoint];
            issues.AddRange(EvaluateBudget(endpoint, small, large, budget));
        }

        // Shared sender & recipient setup per pair (fresh data per scenario).
        var aSmall = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueName("qcsa")));
        var bSmall = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueName("qcsb")));
        var aLarge = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueName("qcla")));
        var bLarge = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueName("qclb")));

        using (var scope = host.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            await SeedPendingEnvelopesAsync(db, bSmall.DeviceId, aSmall.DeviceId, 2);
            await SeedPendingEnvelopesAsync(db, bLarge.DeviceId, aLarge.DeviceId, 50);

            await SeedGroupsAsync(db, aSmall.UserId, 2);
            await SeedGroupsAsync(db, aLarge.UserId, 50);

            await SeedOtksAsync(db, bSmall.DeviceId, 1000, 2);
            await SeedOtksAsync(db, bLarge.DeviceId, 1000, 50);

            await SeedRefreshTokensAsync(db, aSmall.DeviceId, 2);
            await SeedRefreshTokensAsync(db, aLarge.DeviceId, 50);

            await SeedAttachmentsAsync(db, aSmall.DeviceId, bSmall.UserId, 2);
            await SeedAttachmentsAsync(db, aLarge.DeviceId, bLarge.UserId, 50);
        }

        using var cASmall = TestFlows.ClientFor(host, aSmall);
        using var cBSmall = TestFlows.ClientFor(host, bSmall);
        using var cALarge = TestFlows.ClientFor(host, aLarge);
        using var cBLarge = TestFlows.ClientFor(host, bLarge);

        // Warm up EF model compilation and one-time AppVersion updates on all 4 devices.
        _ = await TestFlows.SendOpaqueAsync(cASmall, bSmall, "warmup-s");
        _ = await cBSmall.GetAsync("/v1/messages/pending?limit=50");
        _ = await TestFlows.SendOpaqueAsync(cALarge, bLarge, "warmup-l");
        _ = await cBLarge.GetAsync("/v1/messages/pending?limit=50");

        // 1. POST /v1/messages
        var sendSmall = await MeasureAsync(interceptor, () => TestFlows.SendOpaqueAsync(cASmall, bSmall, "msg-s"));
        var sendLarge = await MeasureAsync(interceptor, () => TestFlows.SendOpaqueAsync(cALarge, bLarge, "msg-l"));
        RecordAndCheck("POST /v1/messages", sendSmall, sendLarge);

        // 2. GET /v1/messages/pending
        var pendSmall = await MeasureAsync(interceptor, () => cBSmall.GetAsync("/v1/messages/pending?limit=50"));
        var pendLarge = await MeasureAsync(interceptor, () => cBLarge.GetAsync("/v1/messages/pending?limit=50"));
        RecordAndCheck("GET /v1/messages/pending", pendSmall, pendLarge);

        // 3. GET /v1/groups
        var grpSmall = await MeasureAsync(interceptor, () => cASmall.GetAsync("/v1/groups?limit=50"));
        var grpLarge = await MeasureAsync(interceptor, () => cALarge.GetAsync("/v1/groups?limit=50"));
        RecordAndCheck("GET /v1/groups", grpSmall, grpLarge);

        // 4. GET /v1/groups/{id}/members
        var gSmall = await SignedGroup.CreateAsync(cASmall, aSmall, [bSmall], null);
        var gLarge = await SignedGroup.CreateAsync(cALarge, aLarge, [bLarge], null);
        using (var scope = host.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            await SeedGroupMembersAsync(db, gSmall.Id, 2);
            await SeedGroupMembersAsync(db, gLarge.Id, 50);
        }
        var memSmall = await MeasureAsync(interceptor, () => cASmall.GetAsync($"/v1/groups/{gSmall.Id}/members"));
        var memLarge = await MeasureAsync(interceptor, () => cALarge.GetAsync($"/v1/groups/{gLarge.Id}/members"));
        RecordAndCheck("GET /v1/groups/{id}/members", memSmall, memLarge);

        // 5. GET /v1/users/{u}/devices/{d}/prekey-bundle
        var pkSmall = await MeasureAsync(interceptor, () => cASmall.GetAsync($"/v1/users/{bSmall.UserId}/devices/{bSmall.DeviceId}/prekey-bundle"));
        var pkLarge = await MeasureAsync(interceptor, () => cALarge.GetAsync($"/v1/users/{bLarge.UserId}/devices/{bLarge.DeviceId}/prekey-bundle"));
        RecordAndCheck("GET /v1/users/{u}/devices/{d}/prekey-bundle", pkSmall, pkLarge);

        // 6. GET /v1/accounts/me/export (streamed)
        var expSmall = await MeasureAsync(interceptor, () => cASmall.GetAsync("/v1/accounts/me/export"));
        var expLarge = await MeasureAsync(interceptor, () => cALarge.GetAsync("/v1/accounts/me/export"));
        RecordAndCheck("GET /v1/accounts/me/export", expSmall, expLarge);

        // 7 & 8. POST /v1/auth/challenge & POST /v1/auth/verify
        var (_, phoneSmall) = HttpClientExtensions.KitFor(aSmall.DeviceId);
        var (_, phoneLarge) = HttpClientExtensions.KitFor(aLarge.DeviceId);
        LoginChallengeDto? chSmallDto = null;
        LoginChallengeDto? chLargeDto = null;
        int chSmallCount, chLargeCount;
        using (var sc = interceptor.BeginScope())
        {
            var r = await setup.PostAsJsonAsync("/v1/auth/challenge", new CreateChallengeRequest(phoneSmall.Id));
            r.EnsureSuccessStatusCode();
            chSmallDto = await r.Content.ReadFromJsonAsync<LoginChallengeDto>();
            chSmallCount = sc.Count;
        }
        using (var sc = interceptor.BeginScope())
        {
            var r = await setup.PostAsJsonAsync("/v1/auth/challenge", new CreateChallengeRequest(phoneLarge.Id));
            r.EnsureSuccessStatusCode();
            chLargeDto = await r.Content.ReadFromJsonAsync<LoginChallengeDto>();
            chLargeCount = sc.Count;
        }
        RecordAndCheck("POST /v1/auth/challenge", chSmallCount, chLargeCount);

        var verSmallReq = ChallengeKit.Signed(chSmallDto!, phoneSmall.Id, phoneSmall, phoneSmall);
        var verLargeReq = ChallengeKit.Signed(chLargeDto!, phoneLarge.Id, phoneLarge, phoneLarge);
        var verSmall = await MeasureAsync(interceptor, () => setup.PostAsJsonAsync("/v1/auth/verify", verSmallReq));
        var verLarge = await MeasureAsync(interceptor, () => setup.PostAsJsonAsync("/v1/auth/verify", verLargeReq));
        RecordAndCheck("POST /v1/auth/verify", verSmall, verLarge);

        // 9. POST /v1/auth/refresh
        var refSmall = await MeasureAsync(interceptor, () => setup.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(aSmall.RefreshToken)));
        var refLarge = await MeasureAsync(interceptor, () => setup.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(aLarge.RefreshToken)));
        RecordAndCheck("POST /v1/auth/refresh", refSmall, refLarge);

        // 10. POST /v1/attachments
        cASmall.DefaultRequestHeaders.TryAddWithoutValidation("X-Gdot-Download-Token-Hash", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        cALarge.DefaultRequestHeaders.TryAddWithoutValidation("X-Gdot-Download-Token-Hash", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        var attSmall = await MeasureAsync(interceptor, () => cASmall.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(bSmall.UserId, 1024)));
        var attLarge = await MeasureAsync(interceptor, () => cALarge.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(bLarge.UserId, 1024)));
        RecordAndCheck("POST /v1/attachments", attSmall, attLarge);

        var allowlistedIds = EndpointBudgets.Values
            .Where(b => b.AllowlistTrackerId is not null)
            .Select(b => b.AllowlistTrackerId!);
        var capIssues = Security.EndpointSecurityGuardsTests.CheckAllowlistCaps(allowlistedIds, AllowlistCaps);

        Assert.True(capIssues.Count == 0, $"Query-count allow-list cap issues: {string.Join("; ", capIssues)}");
        Assert.True(issues.Count == 0,
            $"Hot-endpoint SQL query-count violation(s):\n{string.Join("\n", issues)}");
    }

    // --- Positive & negative synthetic tests ---
    [Fact]
    public void SyntheticEvaluator_CatchesNPlusOne_BudgetExceeded_AndZeroQueries()
    {
        Assert.Empty(EvaluateBudget("GET /ok", smallCount: 4, largeCount: 4, new QueryBudget(MaxCommands: 6)));
        Assert.Contains(
            EvaluateBudget("GET /nplus1", smallCount: 4, largeCount: 52, new QueryBudget(MaxCommands: 60)),
            i => i.Contains("grew with N"));
        Assert.Contains(
            EvaluateBudget("GET /over", smallCount: 12, largeCount: 12, new QueryBudget(MaxCommands: 10)),
            i => i.Contains("exceeds budget"));
        Assert.Contains(
            EvaluateBudget("GET /zero", smallCount: 0, largeCount: 0, new QueryBudget(MaxCommands: 10)),
            i => i.Contains("expected >0 SQL commands"));
    }

    [Fact]
    public void SqlCommandCounterInterceptor_CountsScopedCommandsOnly()
    {
        var interceptor = new SqlCommandCounterInterceptor();
        using var outer = interceptor.BeginScope();
        Assert.Equal(0, outer.Count);
        Assert.Empty(outer.Commands);
    }
}
