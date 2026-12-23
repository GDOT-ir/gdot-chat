using System.Data.Common;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-13: genesis membership verification must check every member's Master Identity Key with a
/// constant number of <c>device_lists</c> queries (no N+1), while keeping the original error
/// semantics and always using each member's newest device list.
/// Every test registers its own users, so it never depends on data left by other tests.
/// </summary>
[Collection("Integration")]
public sealed class GroupMembershipBatchingPerf13Tests
{
    private readonly HttpClient _client;
    private readonly GdotChatWebApplicationFactory _factory;

    public GroupMembershipBatchingPerf13Tests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateClient();
    }

    private sealed record Registered(AuthResultDto Auth, KitAccount Account, KitDevice Phone);

    private async Task<Registered> RegisterAsync()
    {
        var auth = await _client.RegisterAsync();
        var (acct, phone) = HttpClientExtensions.KitFor(auth.DeviceId);
        return new Registered(auth, acct, phone);
    }

    private async Task<List<Registered>> RegisterManyAsync(int count)
    {
        var list = new List<Registered>(count);
        for (var i = 0; i < count; i++)
            list.Add(await RegisterAsync());
        return list;
    }

    private async Task<AppDbContext> NewDbAsync(DbCommandInterceptor? interceptor = null)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var existing = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var cs = existing.Database.GetConnectionString()
            ?? existing.Database.GetDbConnection().ConnectionString
            ?? throw new InvalidOperationException("missing connection string");
        var builder = new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(cs);
        if (interceptor is not null) builder.AddInterceptors(interceptor);
        return new AppDbContext(builder.Options);
    }

    /// <summary>Signed genesis for <paramref name="admin"/> plus <paramref name="members"/> (pins overridable).</summary>
    private static string Genesis(
        Registered admin,
        IReadOnlyList<Registered> members,
        Func<Registered, byte[]>? mikOverride = null,
        IReadOnlyList<GroupMembershipCodec.MemberPin>? extraPins = null)
    {
        var pins = new List<GroupMembershipCodec.MemberPin>
        {
            new(admin.Auth.UserId, GroupMembershipCodec.Role.Admin, admin.Account.MikPublic),
        };
        foreach (var m in members)
            pins.Add(new GroupMembershipCodec.MemberPin(
                m.Auth.UserId, GroupMembershipCodec.Role.Member, mikOverride?.Invoke(m) ?? m.Account.MikPublic));
        if (extraPins is not null) pins.AddRange(extraPins);
        var body = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            Guid.NewGuid(), 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            admin.Auth.UserId, admin.Phone.Id, (uint)admin.Account.Current!.List.Version,
            pins, null, null, null));
        return SignedGroup.Envelope(admin.Phone, body);
    }

    private async Task<(int DeviceListQueries, List<string> Sql)> CountGenesisQueriesAsync(string signed)
    {
        var counter = new SqlCapture();
        await using var db = await NewDbAsync(counter);
        var authority = new GroupMembershipAuthority(db, IdentityClock.System);
        counter.Reset();
        var verified = await authority.VerifyGenesisAsync(signed, CancellationToken.None);
        Assert.Equal(GroupMembershipCodec.Op.Genesis, verified.Op.Op);
        var sql = counter.Commands.Where(c => c.Contains("device_lists", StringComparison.Ordinal)).ToList();
        return (sql.Count, sql);
    }

    [Theory]
    [InlineData(5, 25)]
    [InlineData(3, 40)]
    public async Task Genesis_MikVerification_UsesConstantDeviceListQueries_RegardlessOfMemberCount(int small, int large)
    {
        var admin = await RegisterAsync();
        var members = await RegisterManyAsync(large - 1);

        var smallRun = await CountGenesisQueriesAsync(Genesis(admin, members.Take(small - 1).ToList()));
        var largeRun = await CountGenesisQueriesAsync(Genesis(admin, members));

        Assert.Equal(smallRun.DeviceListQueries, largeRun.DeviceListQueries);
        // signer list (by version) + signer newest list + one batched newest-list lookup for all members.
        Assert.True(largeRun.DeviceListQueries <= 3,
            $"expected <= 3 device_lists queries, got {largeRun.DeviceListQueries}:\n{string.Join("\n---\n", largeRun.Sql)}");
        // Exactly one of them is the batched member lookup (IN (...) over many users).
        Assert.Single(largeRun.Sql, s => s.Contains(" IN (", StringComparison.OrdinalIgnoreCase) || s.Contains("ANY (", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task Genesis_MemberWithoutDeviceList_ThrowsNoDeviceList()
    {
        var admin = await RegisterAsync();
        var members = await RegisterManyAsync(4);
        var ghost = new GroupMembershipCodec.MemberPin(Guid.NewGuid(), GroupMembershipCodec.Role.Member, RandomNumberGenerator.GetBytes(32));
        var signed = Genesis(admin, members, extraPins: [ghost]);

        await using var db = await NewDbAsync();
        var authority = new GroupMembershipAuthority(db, IdentityClock.System);
        var ex = await Assert.ThrowsAsync<InvalidMessageRequestException>(() => authority.VerifyGenesisAsync(signed, CancellationToken.None));
        Assert.Equal("Subject has no device list", ex.Message);
    }

    [Fact]
    public async Task Genesis_MemberWithWrongMik_ThrowsMikMismatch()
    {
        var admin = await RegisterAsync();
        var members = await RegisterManyAsync(5);
        var wrongUser = members[3].Auth.UserId;
        var signed = Genesis(admin, members, mikOverride: m =>
            m.Auth.UserId == wrongUser ? RandomNumberGenerator.GetBytes(32) : m.Account.MikPublic);

        await using var db = await NewDbAsync();
        var authority = new GroupMembershipAuthority(db, IdentityClock.System);
        var ex = await Assert.ThrowsAsync<InvalidMessageRequestException>(() => authority.VerifyGenesisAsync(signed, CancellationToken.None));
        Assert.Equal("Subject identity key does not match the signed statement", ex.Message);
    }

    /// <summary>Appends device-list versions 2 and 3 for the user, with version 3 carrying <paramref name="v3Mik"/>.</summary>
    private async Task AppendVersions2And3Async(Guid userId, byte[] v3Mik)
    {
        await using var db = await NewDbAsync();
        var v1 = await db.Set<StoredDeviceList>().AsNoTracking().SingleAsync(x => x.UserId == userId && x.Version == 1);
        var decoded = DeviceListCodec.Decode(v1.Body);
        foreach (var version in new long[] { 2, 3 })
        {
            var list = decoded with
            {
                Version = version,
                MikPublic = version == 3 ? v3Mik : decoded.MikPublic,
                PrevHash = v1.ListHash,
            };
            db.Set<StoredDeviceList>().Add(new StoredDeviceList
            {
                Id = Guid.NewGuid(),
                UserId = userId,
                Version = version,
                PrevHash = v1.ListHash,
                ListHash = v1.ListHash,
                Body = DeviceListCodec.Encode(list),
                SignerKind = v1.SignerKind,
                SignedEnvelope = v1.SignedEnvelope,
                IssuedAtMs = v1.IssuedAtMs,
                CreatedAt = DateTimeOffset.UtcNow,
            });
        }
        await db.SaveChangesAsync();
        var versions = await db.Set<StoredDeviceList>().AsNoTracking().Where(x => x.UserId == userId).Select(x => x.Version).OrderBy(v => v).ToListAsync();
        Assert.Equal(new long[] { 1, 2, 3 }, versions);
    }

    [Fact]
    public async Task Genesis_MultiVersionDeviceList_UsesNewestVersion_WhenNewestMikDiffers()
    {
        var admin = await RegisterAsync();
        var members = await RegisterManyAsync(4);
        var target = members[2];
        var newMik = RandomNumberGenerator.GetBytes(32);
        await AppendVersions2And3Async(target.Auth.UserId, newMik);

        await using var db = await NewDbAsync();
        var authority = new GroupMembershipAuthority(db, IdentityClock.System);

        // Pinning the OLD (v1/v2) MIK must fail, because v3 is the newest list.
        var stale = Genesis(admin, members);
        var ex = await Assert.ThrowsAsync<InvalidMessageRequestException>(() => authority.VerifyGenesisAsync(stale, CancellationToken.None));
        Assert.Equal("Subject identity key does not match the signed statement", ex.Message);

        // Pinning the v3 MIK must succeed.
        var fresh = Genesis(admin, members, mikOverride: m => m.Auth.UserId == target.Auth.UserId ? newMik : m.Account.MikPublic);
        var ok = await authority.VerifyGenesisAsync(fresh, CancellationToken.None);
        Assert.Equal(5, ok.State.Members.Count);
    }

    [Fact]
    public async Task Genesis_MultiVersionDeviceList_UnchangedMik_StillVerifies()
    {
        var admin = await RegisterAsync();
        var members = await RegisterManyAsync(4);
        var target = members[1];
        await AppendVersions2And3Async(target.Auth.UserId, target.Account.MikPublic);

        var counter = new SqlCapture();
        await using var db = await NewDbAsync(counter);
        var authority = new GroupMembershipAuthority(db, IdentityClock.System);
        counter.Reset();
        var ok = await authority.VerifyGenesisAsync(Genesis(admin, members), CancellationToken.None);
        Assert.Equal(5, ok.State.Members.Count(m => m.Active));
        var batched = counter.Commands.Count(c => c.Contains("device_lists", StringComparison.Ordinal));
        Assert.True(batched <= 3, $"expected <= 3 device_lists queries, got {batched}");
    }

    private sealed class SqlCapture : DbCommandInterceptor
    {
        private readonly List<string> _commands = [];
        public IReadOnlyList<string> Commands { get { lock (_commands) return _commands.ToList(); } }
        public void Reset() { lock (_commands) _commands.Clear(); }

        private void Record(DbCommand c) { lock (_commands) _commands.Add(c.CommandText); }

        public override InterceptionResult<DbDataReader> ReaderExecuting(DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result)
        {
            Record(command);
            return base.ReaderExecuting(command, eventData, result);
        }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            Record(command);
            return base.ReaderExecutingAsync(command, eventData, result, cancellationToken);
        }
    }
}

