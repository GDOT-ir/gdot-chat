using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Npgsql;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-51: registrationId is only meaningful per device address (Signal protocol uses each
/// device's UUID with SIGNAL_ADDRESS_DEVICE_ID = 1). Dropping the unused unique index
/// IX_devices_UserId_RegistrationId fixes collisions across direct link approve, two-device
/// co-sign, and account recovery. Also verifies SaveOrConflictAsync maps database conflicts
/// cleanly without leaking raw PostgreSQL error text in 409 responses.
/// </summary>
[Collection("Integration")]
public sealed class DeviceRegistrationIdSec51Tests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    private readonly WebApplicationFactory<Program> _factory;

    public DeviceRegistrationIdSec51Tests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory.IdentityHost;
    }

    private sealed record Link(Guid Id, byte[] Secret, KitDevice Device)
    {
        public string SecretB64 => Convert.ToBase64String(Secret);
    }

    private static KitDevice NewPhoneWithRegistrationId(KitAccount acct, int registrationId, HwLevel hw = HwLevel.TEE)
    {
        var (priv, pub) = SignedPreKeySignature.GenerateIdentityKeyPair();
        var d = new KitDevice(priv, pub, registrationId) { Hw = hw };
        acct.Phones.Add(d);
        return d;
    }

    private static async Task<Link> CreateLinkAsync(WebApplicationFactory<Program> host, KitDevice d)
    {
        var secret = RandomNumberGenerator.GetBytes(32);
        using var anon = host.CreateClient();
        var req = new CreateLinkSessionRequest(
            Convert.ToBase64String(SHA256.HashData(secret)),
            Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)),
            Convert.ToBase64String(d.IdentityKey),
            Convert.ToBase64String(d.DskPublic),
            (byte)d.Hw,
            d.Bundle());
        var r = await anon.PostAsJsonAsync("/v1/link-sessions", req);
        Assert.Equal(HttpStatusCode.Created, r.StatusCode);
        var res = (await r.Content.ReadFromJsonAsync<CreateLinkSessionResult>())!;
        return new Link(res.LinkId, secret, d);
    }

    private static string Cipher(int n = 48) => Convert.ToBase64String(RandomNumberGenerator.GetBytes(n));

    private static SignedDeviceList PendingAdd(KitAccount acct, KitDevice by, KitDevice newDevice)
    {
        var v = acct.Current!.List.Version + 1;
        var t = acct.NextIssuedAt();
        return acct.SignDsk(acct.Body(v, [.. acct.Carried(), acct.Entry(newDevice, acct.Endorse(by, newDevice), v, pending: true, activatesAt: t + H48)], issuedAt: t), by);
    }

    private static DeviceList InstantBody(KitAccount acct, KitDevice newDevice, DskCert cert)
    {
        var v = acct.Current!.List.Version + 1;
        return acct.Body(v, [.. acct.Carried(), acct.Entry(newDevice, cert, v)]);
    }

    private static async Task<HttpClient> LoginAsync(WebApplicationFactory<Program> host, KitDevice d) =>
        ChallengeKit.Authed(host, await ChallengeKit.LoginAsync(host, d));

    private static async Task<Device> DeviceAsync(WebApplicationFactory<Program> host, Guid id)
    {
        using var scope = host.Services.CreateScope();
        return await IdentityApi.Db(scope).Devices.AsNoTracking().SingleAsync(d => d.Id == id);
    }

    private static HttpRequestMessage WithSecret(HttpMethod m, string url, string secret)
    {
        var req = new HttpRequestMessage(m, url);
        req.Headers.Add("X-Link-Secret", secret);
        return req;
    }

    private static void AssertNoRawPostgresLeak(string body, params string[] extraForbidden)
    {
        string[] forbidden =
        [
            "23505",
            "40001",
            "40P01",
            "duplicate key",
            "violates unique",
            "constraint",
            "IX_",
            "PK_",
            "FK_",
            "PostgresException",
            "Npgsql",
            "DETAIL:",
            "ERROR:",
            "SQLSTATE",
            .. extraForbidden,
        ];
        foreach (var token in forbidden)
            Assert.DoesNotContain(token, body, StringComparison.OrdinalIgnoreCase);
    }

    private sealed class RecordingLogger<T> : ILogger<T>
    {
        public ConcurrentQueue<(LogLevel Level, Exception? Exception, string Message)> Entries { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter) =>
            Entries.Enqueue((logLevel, exception, formatter(state, exception)));
    }

    private sealed class InjectBeforeSaveInterceptor : SaveChangesInterceptor
    {
        private readonly Func<DbContext, CancellationToken, Task> _beforeSave;
        private int _fired;

        public InjectBeforeSaveInterceptor(Func<DbContext, CancellationToken, Task> beforeSave) =>
            _beforeSave = beforeSave;

        public override async ValueTask<InterceptionResult<int>> SavingChangesAsync(
            DbContextEventData eventData,
            InterceptionResult<int> result,
            CancellationToken cancellationToken = default)
        {
            if (eventData.Context is not null && Interlocked.Exchange(ref _fired, 1) == 0)
                await _beforeSave(eventData.Context, cancellationToken);
            return result;
        }
    }

    private sealed class NoOpConnectionTerminator : IDeviceConnectionTerminator
    {
        public int DisconnectDevice(Guid deviceId) => 0;
    }

    private sealed class NoOpKtLog : IKtLog
    {
        public Task AppendAsync(Guid userId, long version, byte[] listHash, long issuedAtMs, CancellationToken ct = default) =>
            throw new InvalidOperationException("should not reach KT append on conflict");
    }

    [Fact]
    public async Task Migration_DroppedUniqueRegistrationIdIndex_AndCreatedNonUniqueUserIdIndex()
    {
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);

        await using var conn = db.Database.GetDbConnection();
        if (conn.State != System.Data.ConnectionState.Open)
            await conn.OpenAsync();

        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT i.relname AS index_name,
                   ix.indisunique AS is_unique,
                   array_to_string(
                       ARRAY(
                           SELECT a.attname
                           FROM unnest(ix.indkey::int[]) WITH ORDINALITY AS k(attnum, ord)
                           JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
                           ORDER BY k.ord
                       ),
                       ','
                   ) AS cols
            FROM pg_class t
            JOIN pg_index ix ON t.oid = ix.indrelid
            JOIN pg_class i ON i.oid = ix.indexrelid
            JOIN pg_namespace ns ON ns.oid = t.relnamespace
            WHERE ns.nspname = current_schema()
              AND t.relname = 'devices'
            ORDER BY i.relname;
            """;

        var indexes = new List<(string Name, bool IsUnique, string Cols)>();
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync())
            indexes.Add((reader.GetString(0), reader.GetBoolean(1), reader.GetString(2)));

        Assert.DoesNotContain(indexes, ix => ix.Name == "IX_devices_UserId_RegistrationId");
        Assert.DoesNotContain(indexes, ix => ix.IsUnique && ix.Cols == "UserId,RegistrationId");
        Assert.Contains(indexes, ix => ix.Name == "IX_devices_UserId" && !ix.IsUnique && ix.Cols == "UserId");
    }

    [Fact]
    public async Task DirectLinkApprove_Succeeds_WhenBothDevicesShareRegistrationId()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;

        var b = NewPhoneWithRegistrationId(acct, a.RegistrationId);
        Assert.Equal(a.RegistrationId, b.RegistrationId);
        var link = await CreateLinkAsync(_factory, b);
        using var aClient = await LoginAsync(_factory, a);

        var v2 = PendingAdd(acct, a, b);
        var r = await aClient.PostAsJsonAsync(
            $"/v1/link-sessions/{link.Id}/approve",
            new ApproveLinkSessionRequest(link.SecretB64, KitAccount.B64(v2), Cipher()));
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        acct.Accept(v2);

        var rowA = await DeviceAsync(_factory, a.Id);
        var rowB = await DeviceAsync(_factory, b.Id);
        Assert.Equal(a.RegistrationId, rowA.RegistrationId);
        Assert.Equal(a.RegistrationId, rowB.RegistrationId);
        Assert.Equal(DeviceState.Pending, rowB.State);
    }

    [Fact]
    public async Task CoSign_Succeeds_WhenNewDeviceSharesRegistrationIdWithExistingDevice()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;

        var c = NewPhoneWithRegistrationId(acct, a.RegistrationId);
        var v2 = acct.SignMik(InstantBody(acct, c, acct.MikCert(c)));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, c.Bundle())).StatusCode);

        using var aClient = await LoginAsync(_factory, a);
        using var cClient = await LoginAsync(_factory, c);

        // Third device shares the exact same RegistrationId as both A and C.
        var b = NewPhoneWithRegistrationId(acct, a.RegistrationId);
        var link = await CreateLinkAsync(_factory, b);
        var body = InstantBody(acct, b, acct.Endorse(a, b));
        var bytes = DeviceListCodec.Encode(body);
        var sigA = a.SignP256(DeviceListHashing.ListSigMessage(bytes));

        var draftResp = await aClient.PostAsJsonAsync(
            $"/v1/link-sessions/{link.Id}/cosign-draft",
            new CosignDraftRequest(link.SecretB64, Convert.ToBase64String(bytes), Convert.ToBase64String(sigA), Cipher()));
        Assert.Equal(HttpStatusCode.Accepted, draftResp.StatusCode);

        var reqs = (await cClient.GetFromJsonAsync<List<CosignRequestDto>>("/v1/link-sessions/cosign-requests"))!;
        var req = Assert.Single(reqs, x => x.LinkId == link.Id);
        var sigC = c.SignP256(DeviceListHashing.ListSigMessage(Convert.FromBase64String(req.DraftBodyBase64)));

        var cosignResp = await cClient.PostAsJsonAsync(
            $"/v1/link-sessions/{link.Id}/cosign",
            new CosignRequest(Convert.ToBase64String(sigC)));
        Assert.Equal(HttpStatusCode.OK, cosignResp.StatusCode);

        var rowA = await DeviceAsync(_factory, a.Id);
        var rowB = await DeviceAsync(_factory, b.Id);
        var rowC = await DeviceAsync(_factory, c.Id);
        Assert.Equal(a.RegistrationId, rowA.RegistrationId);
        Assert.Equal(a.RegistrationId, rowB.RegistrationId);
        Assert.Equal(a.RegistrationId, rowC.RegistrationId);
        Assert.Equal(DeviceState.Active, rowB.State);

        using var anon = _factory.CreateClient();
        var result = await anon.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{link.Id}/result", link.SecretB64));
        Assert.Equal(HttpStatusCode.OK, result.StatusCode);
        Assert.Equal("approved", (await result.Content.ReadFromJsonAsync<LinkSessionResultDto>())!.Status);
    }

    [Fact]
    public async Task Recovery_Succeeds_WhenNewDeviceReusesRevokedDeviceRegistrationId()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;

        var fresh = NewPhoneWithRegistrationId(acct, a.RegistrationId);
        acct.RotateUsk(KitAccount.NewEdKey());
        var recovery = acct.SignMik(acct.Body(
            2,
            [acct.Entry(fresh, acct.MikCert(fresh), 2)],
            [new RemovedDevice(a.Id, RemovalReason.REVOKE)]));

        var resp = await IdentityApi.SubmitAndAcceptAsync(_factory, acct, recovery, fresh.Bundle());
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        var rowA = await DeviceAsync(_factory, a.Id);
        var rowFresh = await DeviceAsync(_factory, fresh.Id);
        Assert.Equal(DeviceState.Revoked, rowA.State);
        Assert.Equal(DeviceState.Active, rowFresh.State);
        Assert.Equal(rowA.RegistrationId, rowFresh.RegistrationId);

        var freshAuth = await ChallengeKit.LoginAsync(_factory, fresh);
        Assert.Equal(acct.AccountId, freshAuth.UserId);
        Assert.Equal(fresh.Id, freshAuth.DeviceId);
    }

    [Fact]
    public async Task SaveConflict_RealPostgres23505_Returns409WithoutRawDbText_AndLogsWarning()
    {
        var logger = new RecordingLogger<DeviceListService>();
        var collidingUsername = $"sec51_{Guid.NewGuid():N}"[..20];
        var acct = new KitAccount();
        using var _ = acct;
        var phone = acct.NewPhone();
        var v1 = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone), 1)]));

        var interceptor = new InjectBeforeSaveInterceptor(async (_, ct) =>
        {
            // Insert the colliding username on an independent scope right after CreateAccountAsync's
            // pre-check passes, so PostgreSQL itself raises a real 23505 unique violation on save.
            using var otherScope = _factory.Services.CreateScope();
            var otherDb = IdentityApi.Db(otherScope);
            otherDb.Users.Add(new User
            {
                Id = Guid.NewGuid(),
                Username = collidingUsername,
                CreatedAt = DateTimeOffset.UtcNow,
            });
            await otherDb.SaveChangesAsync(ct);
        });

        await using var host = _factory.WithWebHostBuilder(b => b.ConfigureTestServices(services =>
        {
            services.AddSingleton<ILogger<DeviceListService>>(logger);
            services.AddScoped<IDeviceListService>(sp =>
            {
                var baseOpts = sp.GetRequiredService<DbContextOptions<AppDbContext>>();
                var opts = new DbContextOptionsBuilder<AppDbContext>(baseOpts)
                    .AddInterceptors(interceptor)
                    .Options;
                var db = new AppDbContext(opts);
                return new DeviceListService(
                    db,
                    sp.GetRequiredService<IKtLog>(),
                    sp.GetRequiredService<IDeviceConnectionTerminator>(),
                    sp.GetRequiredService<IOptions<IdentityOptions>>(),
                    sp.GetRequiredService<IdentityClock>(),
                    sp.GetService<IMessageNotifier>(),
                    logger);
            });
        }));

        using var anon = host.CreateClient();
        var resp = await anon.PostAsJsonAsync(
            "/v1/accounts",
            new CreateAccountRequest(collidingUsername, KitAccount.B64(v1), phone.Bundle()));
        Assert.Equal(HttpStatusCode.Conflict, resp.StatusCode);

        var rawBody = await resp.Content.ReadAsStringAsync();
        Assert.Contains("CONFLICT:", rawBody);
        AssertNoRawPostgresLeak(rawBody, collidingUsername, "users");

        var warning = Assert.Single(logger.Entries, e => e.Level == LogLevel.Warning);
        Assert.NotNull(warning.Exception);
        var pgEx = Assert.IsType<PostgresException>(warning.Exception!.InnerException);
        Assert.Equal("23505", pgEx.SqlState);
    }

    [Theory]
    [InlineData("23505", "device list conflicts with existing state")]
    [InlineData("40001", "device list changed concurrently; retry")]
    [InlineData("40P01", "device list changed concurrently; retry")]
    [InlineData("other", "device list changed concurrently or conflicts with existing state")]
    public async Task SaveConflict_SubmitAsync_MapsSqlStatesCleanly_WithoutLeakingRawDbText(
        string kind,
        string expectedDetail)
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var v2 = PendingAdd(acct, a, b);

        var secretMarker = $"secret_{Guid.NewGuid():N}";
        Exception inner = kind == "other"
            ? new InvalidOperationException($"DETAIL: Key (col)=({secretMarker}) violates constraint IX_secret")
            : new PostgresException($"duplicate key {secretMarker}", "ERROR", "ERROR", kind, detail: $"Key (col)=({secretMarker})");

        var interceptor = new InjectBeforeSaveInterceptor((_, _) =>
            throw new DbUpdateException($"outer {secretMarker}", inner));

        var logger = new RecordingLogger<DeviceListService>();
        using var scope = _factory.Services.CreateScope();
        var baseOpts = scope.ServiceProvider.GetRequiredService<DbContextOptions<AppDbContext>>();
        var opts = new DbContextOptionsBuilder<AppDbContext>(baseOpts)
            .AddInterceptors(interceptor)
            .Options;
        await using var db = new AppDbContext(opts);
        var svc = new DeviceListService(
            db,
            new NoOpKtLog(),
            new NoOpConnectionTerminator(),
            Options.Create(new IdentityOptions()),
            IdentityClock.System,
            notifier: null,
            logger: logger);

        var ex = await Assert.ThrowsAsync<DeviceListConflictException>(() =>
            svc.SubmitAsync(acct.AccountId, new SubmitDeviceListRequest(KitAccount.B64(v2), [b.Bundle()])));

        Assert.Equal("CONFLICT", ex.Code);
        Assert.Equal($"CONFLICT: {expectedDetail}", ex.Message);
        AssertNoRawPostgresLeak(ex.Message, secretMarker);

        var warning = Assert.Single(logger.Entries, e => e.Level == LogLevel.Warning);
        Assert.NotNull(warning.Exception);
    }
}
