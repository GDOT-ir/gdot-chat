using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text;
using GdotChat.Api.Authorization;
using GdotChat.Api.Controllers;
using GdotChat.Api.Extensions;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Infrastructure.Pir;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.EntityFrameworkCore;
using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;
using Xunit;

namespace GdotChat.Tests;

/// <summary>
/// Isolated API + unit tests for Phase 3 PIR status endpoints, fail-closed auth, rate limits, slot rotation, and sidecar outage isolation.
/// Creates its own self-contained fixtures with zero dependency on Postgres, MinIO, or Docker.
/// </summary>
public sealed partial class PirStatusApiTests
{
    private const string TestSigningKey = "gdot-pir-status-api-test-signing-key-32bytes!";

    private sealed class FakePirSidecarClient : IPirSidecarClient
    {
        public bool Unavailable { get; set; }
        public bool PirModeOnly { get; set; }
        public long NumSlots { get; set; } = 2048;
        public Dictionary<int, byte[]> Slots { get; } = new();
        public HashSet<int> DeletedSlots { get; } = new();

        public Task<PirSidecarMeta> GetMetaAsync(CancellationToken ct = default)
        {
            if (Unavailable) throw new PirSidecarUnavailableException("down");
            return Task.FromResult(new PirSidecarMeta(
                PirModeOnly ? "pir" : "board", NumSlots, Slots.Count, 64, 2048, 2048 * 32, 1, 1, PirModeOnly ? 0 : 10000));
        }

        public List<int> PutSlots { get; } = new();

        public Task PutSlotAsync(int slotIndex, ReadOnlyMemory<byte> encryptedSlot64, CancellationToken ct = default)
        {
            if (Unavailable) throw new PirSidecarUnavailableException("down");
            PutSlots.Add(slotIndex);
            Slots[slotIndex] = encryptedSlot64.ToArray();
            return Task.CompletedTask;
        }

        public Task DeleteSlotAsync(int slotIndex, CancellationToken ct = default)
        {
            if (Unavailable) throw new PirSidecarUnavailableException("down");
            Slots.Remove(slotIndex);
            DeletedSlots.Add(slotIndex);
            return Task.CompletedTask;
        }

        public HashSet<string> RegisteredSessions { get; } = new();
        public Task RegisterSessionKeyAsync(string sessionId, ReadOnlyMemory<byte> yBodyBytes, CancellationToken ct = default)
        {
            if (Unavailable) throw new PirSidecarUnavailableException("down");
            RegisteredSessions.Add(sessionId);
            return Task.CompletedTask;
        }
        public Task EvictSessionKeyAsync(string sessionId, CancellationToken ct = default)
        {
            if (Unavailable) throw new PirSidecarUnavailableException("down");
            RegisteredSessions.Remove(sessionId);
            return Task.CompletedTask;
        }
        public Task<byte[]> QueryRegisteredAsync(string sessionId, ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default)
        {
            if (Unavailable) throw new PirSidecarUnavailableException("down");
            if (!RegisteredSessions.Contains(sessionId)) throw new PirSessionKeyMissingException("missing");
            return Task.FromResult(new byte[128]);
        }
        public Task<byte[]> QueryAsync(ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default)
        {
            if (Unavailable) throw new PirSidecarUnavailableException("down");
            if (queryBytes.Length == 4 && queryBytes.Span[0] == 0xde) throw new ArgumentException("bad");
            return Task.FromResult(new byte[] { 1, 2, 3, 4 });
        }

        public Task<byte[]> GetBoardAsync(CancellationToken ct = default)
        {
            if (Unavailable) throw new PirSidecarUnavailableException("down");
            if (PirModeOnly) throw new PirBoardDisabledException("pir mode");
            return Task.FromResult(new byte[2048 * 32]);
        }
    }

    private static async Task<(WebApplication App, HttpClient Client, FakePirSidecarClient Sidecar)> CreateTestHostAsync(int queryLimitPerMin = 10, int writeLimitPerMin = 6, int metaLimitPerMin = 30, int sessionKeyLimitPerMin = 20, IPirSlotRegistry? registry = null)
    {
        var sidecar = new FakePirSidecarClient();
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["PirStatus:Enabled"] = "true",
            ["PirStatus:QueryPermitLimitPerMinute"] = queryLimitPerMin.ToString(),
            ["PirStatus:WritePermitLimitPerMinute"] = writeLimitPerMin.ToString(),
            ["PirStatus:MetaPermitLimitPerMinute"] = metaLimitPerMin.ToString(),
            ["PirStatus:SessionKeyPermitLimitPerMinute"] = sessionKeyLimitPerMin.ToString(),
            ["PirStatus:MaxQueryBytes"] = "524288",
        });

        var keyBytes = Encoding.UTF8.GetBytes(TestSigningKey);
        builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
            .AddJwtBearer(o =>
            {
                o.TokenValidationParameters = new TokenValidationParameters
                {
                    ValidateIssuer = false,
                    ValidateAudience = false,
                    ValidateLifetime = true,
                    IssuerSigningKey = new SymmetricSecurityKey(keyBytes),
                };
            });
        builder.Services.AddAuthorization(o => o.AddScopePolicies());
        builder.Services.AddSingleton<IAuthorizationHandler, ScopeAuthorizationHandler>();
        var pirDbName = "pir-api-" + Guid.NewGuid().ToString("N");
        builder.Services.AddDbContext<GdotChat.Infrastructure.Persistence.AppDbContext>(o => o.UseInMemoryDatabase(pirDbName));
        builder.Services.AddPirStatus(builder.Configuration);
        if (registry is not null) builder.Services.AddSingleton<IPirSlotRegistry>(registry);
        builder.Services.AddSingleton<IPirSidecarClient>(sidecar);
        builder.Services.AddControllers().AddApplicationPart(typeof(PirStatusController).Assembly);

        var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapControllers();
        await app.StartAsync();
        return (app, app.GetTestClient(), sidecar);
    }

    private static string MintToken(Guid userId, string scopes)
    {
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(TestSigningKey));
        var creds = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);
        var claims = new[]
        {
            new Claim(ClaimTypes.NameIdentifier, userId.ToString()),
            new Claim("sub", userId.ToString()),
            new Claim("device_id", Guid.NewGuid().ToString()),
            new Claim("scope", scopes),
        };
        var token = new JwtSecurityToken(claims: claims, expires: DateTime.UtcNow.AddMinutes(5), signingCredentials: creds);
        return new JwtSecurityTokenHandler().WriteToken(token);
    }

    [Fact]
    public async Task Auth_IsFailClosed_RejectsUnauthenticatedAndNotifyOnlyTokens()
    {
        var (app, client, _) = await CreateTestHostAsync();
        await using var _ = app;

        // Unauthenticated -> 401
        var unauth = await client.GetAsync("/v1/status/meta");
        Assert.Equal(HttpStatusCode.Unauthorized, unauth.StatusCode);

        // Notify-only token -> 403 Forbidden
        var notifyReq = new HttpRequestMessage(HttpMethod.Get, "/v1/status/meta");
        notifyReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(Guid.NewGuid(), AuthScopes.Notify));
        var notifyResp = await client.SendAsync(notifyReq);
        Assert.Equal(HttpStatusCode.Forbidden, notifyResp.StatusCode);

        // Full session token -> 200 OK
        var sessionReq = new HttpRequestMessage(HttpMethod.Get, "/v1/status/meta");
        sessionReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(Guid.NewGuid(), AuthScopes.Session));
        var sessionResp = await client.SendAsync(sessionReq);
        Assert.Equal(HttpStatusCode.OK, sessionResp.StatusCode);
    }

    [Fact]
    public async Task SlotWrite_Validation_And_DeleteRotatesSlot()
    {
        var (app, client, sidecar) = await CreateTestHostAsync();
        await using var _ = app;
        var userId = Guid.NewGuid();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(userId, AuthScopes.Session));

        // Non-64-byte slot -> 400 Bad Request
        var bad = await client.PutAsync("/v1/status/slot", new ByteArrayContent(new byte[16]));
        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);

        // Valid 64-byte ciphertext -> 204 No Content
        var slotBytes = Enumerable.Range(0, 32).Select(i => (byte)i).ToArray();
        var ok = await client.PutAsync("/v1/status/slot", new ByteArrayContent(slotBytes));
        Assert.Equal(HttpStatusCode.NoContent, ok.StatusCode);
        Assert.Single(sidecar.Slots);
        var firstSlot = sidecar.Slots.Keys.Single();

        // Delete & rotate -> wipes old slot and assigns a new distinct slot index
        var del = await client.DeleteAsync("/v1/status/slot");
        Assert.Equal(HttpStatusCode.OK, del.StatusCode);
        Assert.Contains(firstSlot, sidecar.DeletedSlots);
        var body = await del.Content.ReadFromJsonAsync<Dictionary<string, int>>();
        Assert.NotNull(body);
        Assert.NotEqual(firstSlot, body!["newSlotIndex"]);
    }

    [Fact]
    public async Task Query_EnforcesRateLimit_MaxSize_And_SidecarOutageIsolation()
    {
        var (app, client, sidecar) = await CreateTestHostAsync(queryLimitPerMin: 3);
        await using var _ = app;
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(Guid.NewGuid(), AuthScopes.Session));

        // Query before registering session key -> 404 NotFound (session_key_required)
        var r0 = await client.PostAsync("/v1/status/query", new ByteArrayContent(new byte[] { 1, 2, 3 }));
        Assert.Equal(HttpStatusCode.NotFound, r0.StatusCode);
        var reg = await client.PutAsync("/v1/status/session-key", new ByteArrayContent(new byte[512]));
        Assert.Equal(HttpStatusCode.NoContent, reg.StatusCode);
        // 1st and 2nd query succeed (note: r0 used 1 permit, so increase limit to 3 or test with fresh user)
        var r1 = await client.PostAsync("/v1/status/query", new ByteArrayContent(new byte[] { 1, 2, 3 }));
        Assert.Equal(HttpStatusCode.OK, r1.StatusCode);
        var r2 = await client.PostAsync("/v1/status/query", new ByteArrayContent(new byte[] { 1, 2, 3 }));
        Assert.Equal(HttpStatusCode.OK, r2.StatusCode);

        // 3rd query hits per-user rate limit -> 429
        var r3 = await client.PostAsync("/v1/status/query", new ByteArrayContent(new byte[] { 1, 2, 3 }));
        Assert.Equal(HttpStatusCode.TooManyRequests, r3.StatusCode);

        // New user: oversized query (> 512 KiB) -> 413
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(Guid.NewGuid(), AuthScopes.Session));
        var big = await client.PostAsync("/v1/status/query", new ByteArrayContent(new byte[524288 + 64]));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, big.StatusCode);

        // PIR mode disables /v1/status/board with 409 Conflict
        sidecar.PirModeOnly = true;
        var boardConflict = await client.GetAsync("/v1/status/board");
        Assert.Equal(HttpStatusCode.Conflict, boardConflict.StatusCode);

        // Sidecar outage returns 503 cleanly without crashing
        sidecar.Unavailable = true;
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(Guid.NewGuid(), AuthScopes.Session));
        var outage = await client.PostAsync("/v1/status/query", new ByteArrayContent(new byte[] { 9, 9 }));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, outage.StatusCode);
    }

    [Fact]
    public async Task S2SPirStatusActions_HandlesMetaQueryValidationAndDisabled()
    {
        var sidecar = new FakePirSidecarClient();
        var opts = new StaticOptionsMonitor<PirStatusOptions>(new PirStatusOptions { Enabled = true, MaxQueryBytes = 64 });
        // The PIR S2S actions live on S2SFederationController (class-level S2SAuthFilter); they only use their [FromServices] arguments.
        var controller = (S2SFederationController)System.Runtime.CompilerServices.RuntimeHelpers.GetUninitializedObject(typeof(S2SFederationController));

        var metaRes = await controller.GetPirStatusMetaAsync(opts, sidecar, CancellationToken.None);
        Assert.IsType<Microsoft.AspNetCore.Mvc.OkObjectResult>(metaRes);

        var emptyRes = await controller.QueryPirStatusAsync(new S2SFederationController.S2SPirQueryRequest(""), opts, sidecar, CancellationToken.None);
        Assert.IsType<Microsoft.AspNetCore.Mvc.BadRequestObjectResult>(emptyRes);

        var badB64 = await controller.QueryPirStatusAsync(new S2SFederationController.S2SPirQueryRequest("!!!not-base64!!!"), opts, sidecar, CancellationToken.None);
        Assert.IsType<Microsoft.AspNetCore.Mvc.BadRequestObjectResult>(badB64);

        var tooLarge = await controller.QueryPirStatusAsync(new S2SFederationController.S2SPirQueryRequest(Convert.ToBase64String(new byte[128])), opts, sidecar, CancellationToken.None);
        var tooLargeObj = Assert.IsType<Microsoft.AspNetCore.Mvc.ObjectResult>(tooLarge);
        Assert.Equal(413, tooLargeObj.StatusCode);

        var okRes = await controller.QueryPirStatusAsync(new S2SFederationController.S2SPirQueryRequest(Convert.ToBase64String(new byte[16])), opts, sidecar, CancellationToken.None);
        Assert.IsType<Microsoft.AspNetCore.Mvc.OkObjectResult>(okRes);

        var disabledRes = await controller.GetPirStatusMetaAsync(new StaticOptionsMonitor<PirStatusOptions>(new PirStatusOptions { Enabled = false }), sidecar, CancellationToken.None);
        var disabledObj = Assert.IsType<Microsoft.AspNetCore.Mvc.ObjectResult>(disabledRes);
        Assert.Equal(503, disabledObj.StatusCode);
    }


    [Fact]
    public async Task SlotTableFull_Returns503_InsteadOfColliding()
    {
        var (app, client, sidecar) = await CreateTestHostAsync(queryLimitPerMin: 20);
        await using var _ = app;
        sidecar.NumSlots = 2;

        // Fill both slots with two distinct users
        for (var i = 0; i < 2; i++)
        {
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(Guid.NewGuid(), AuthScopes.Session));
            var ok = await client.GetAsync("/v1/status/meta");
            Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        }

        // 3rd user must receive 503 ServiceUnavailable on meta and put-slot (no collision)
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(Guid.NewGuid(), AuthScopes.Session));
        var metaFull = await client.GetAsync("/v1/status/meta");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, metaFull.StatusCode);

        var putFull = await client.PutAsync("/v1/status/slot", new ByteArrayContent(new byte[32]));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, putFull.StatusCode);
    }

    [Fact]
    public async Task AllEndpoints_EnforcePerUserRateLimits_Return429()
    {
        var (app, client, _) = await CreateTestHostAsync(
            queryLimitPerMin: 2,
            writeLimitPerMin: 2,
            metaLimitPerMin: 2,
            sessionKeyLimitPerMin: 2);
        await using var _ = app;
        var userId = Guid.NewGuid();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(userId, AuthScopes.Session));

        // GET /meta: 2 ok, 3rd -> 429
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/status/meta")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/status/meta")).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.GetAsync("/v1/status/meta")).StatusCode);

        // PUT /session-key: 2 ok, 3rd -> 429
        Assert.Equal(HttpStatusCode.NoContent, (await client.PutAsync("/v1/status/session-key", new ByteArrayContent(new byte[64]))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PutAsync("/v1/status/session-key", new ByteArrayContent(new byte[64]))).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.PutAsync("/v1/status/session-key", new ByteArrayContent(new byte[64]))).StatusCode);

        // DELETE /session-key: 2 ok, 3rd -> 429
        Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync("/v1/status/session-key")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync("/v1/status/session-key")).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.DeleteAsync("/v1/status/session-key")).StatusCode);

        // PUT /slot: 2 ok, 3rd -> 429
        Assert.Equal(HttpStatusCode.NoContent, (await client.PutAsync("/v1/status/slot", new ByteArrayContent(new byte[32]))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PutAsync("/v1/status/slot", new ByteArrayContent(new byte[32]))).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.PutAsync("/v1/status/slot", new ByteArrayContent(new byte[32]))).StatusCode);

        // DELETE /slot: 2 ok, 3rd -> 429
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync("/v1/status/slot")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync("/v1/status/slot")).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.DeleteAsync("/v1/status/slot")).StatusCode);
    }


    private sealed class HookedSlotStore(IPirSlotAssignmentStore inner) : IPirSlotAssignmentStore
    {
        public int Finds { get; private set; }
        public Func<int, Task>? AfterFind { get; set; }
        public Task<IReadOnlyList<PirSlotAssignmentRecord>> LoadAllAsync(CancellationToken ct = default) => inner.LoadAllAsync(ct);
        public async Task<PirSlotAssignmentRecord?> FindAsync(Guid userId, CancellationToken ct = default)
        {
            var result = await inner.FindAsync(userId, ct);
            Finds++;
            if (AfterFind is not null) await AfterFind(Finds);
            return result;
        }
        public Task<bool> TrySaveAsync(Guid userId, int slotIndex, int? expectedPreviousSlot, CancellationToken ct = default) => inner.TrySaveAsync(userId, slotIndex, expectedPreviousSlot, ct);
        public Task DeleteAsync(Guid userId, CancellationToken ct = default) => inner.DeleteAsync(userId, ct);
    }

    private static async Task<int> ReadMySlotAsync(HttpClient client)
    {
        var res = await client.GetAsync("/v1/status/meta");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        using var doc = System.Text.Json.JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("mySlotIndex").GetInt32();
    }

    [Fact]
    public async Task MultiProcess_OtherProcessRotates_MetaAndPutUseNewSlotAndNeverWriteOldSlot()
    {
        var (app, client, sidecar) = await CreateTestHostAsync(writeLimitPerMin: 50, metaLimitPerMin: 50);
        await using var _ = app;
        var user = Guid.NewGuid();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(user, AuthScopes.Session));

        AppDbContext NewDb()
        {
            var scope = app.Services.CreateScope();
            return scope.ServiceProvider.GetRequiredService<AppDbContext>();
        }
        var processA = new InMemoryPirSlotRegistry(new EfPirSlotAssignmentStore(NewDb));
        await processA.LoadAsync();

        var original = await ReadMySlotAsync(client);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PutAsync("/v1/status/slot", new ByteArrayContent(new byte[32]))).StatusCode);

        // Process A rotates the same user; another user then takes the freed slot.
        var rotated = (await processA.RotateSlotAsync(user, 2048)).NewSlot;
        sidecar.Slots.Remove(original);
        sidecar.Slots[original] = new byte[] { 9 };

        // Process B writes first: it must use the new slot.
        sidecar.PutSlots.Clear();
        var payload = Enumerable.Repeat((byte)3, 32).ToArray();
        Assert.Equal(HttpStatusCode.NoContent, (await client.PutAsync("/v1/status/slot", new ByteArrayContent(payload))).StatusCode);
        Assert.Equal(new[] { rotated }, sidecar.PutSlots);
        Assert.Equal(new byte[] { 9 }, sidecar.Slots[original]);

        // Process A rotates again; process B's meta must report that slot.
        var (_, rotated2) = await processA.RotateSlotAsync(user, 2048);
        Assert.Equal(rotated2, await ReadMySlotAsync(client));

        // Process A rotates a third time; process B's DELETE must report/delete A's current slot as previous.
        var (_, rotated3) = await processA.RotateSlotAsync(user, 2048);
        sidecar.DeletedSlots.Clear();
        Assert.Equal(HttpStatusCode.OK, (await client.DeleteAsync("/v1/status/slot")).StatusCode);
        Assert.Equal(new[] { rotated3 }, sidecar.DeletedSlots);
    }

    [Fact]
    public async Task MultiProcess_RotationBetweenLookupAndWrite_PutRetriesOnCurrentSlot()
    {
        var dbName = "pir-race-" + Guid.NewGuid().ToString("N");
        AppDbContext NewDb() => new(new DbContextOptionsBuilder<AppDbContext>().UseInMemoryDatabase(dbName).Options);
        var processA = new InMemoryPirSlotRegistry(new EfPirSlotAssignmentStore(NewDb));
        var hooked = new HookedSlotStore(new EfPirSlotAssignmentStore(NewDb));
        var processB = new InMemoryPirSlotRegistry(hooked);

        var user = Guid.NewGuid();
        var original = await processA.GetOrAssignSlotAsync(user, 2048);
        Assert.Equal(original, await processB.GetOrAssignSlotAsync(user, 2048));

        var (app, client, sidecar) = await CreateTestHostAsync(writeLimitPerMin: 50, metaLimitPerMin: 50, registry: processB);
        await using var _ = app;
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", MintToken(user, AuthScopes.Session));
        sidecar.Slots[original] = new byte[] { 9 };

        var start = hooked.Finds;
        int rotated = -1;
        hooked.AfterFind = async n =>
        {
            if (n == start + 1)
            {
                hooked.AfterFind = null;
                rotated = (await processA.RotateSlotAsync(user, 2048)).NewSlot;
            }
        };
        var payload = Enumerable.Repeat((byte)5, 32).ToArray();
        Assert.Equal(HttpStatusCode.NoContent, (await client.PutAsync("/v1/status/slot", new ByteArrayContent(payload))).StatusCode);
        Assert.NotEqual(-1, rotated);
        Assert.Equal(new[] { rotated }, sidecar.PutSlots);
        Assert.Equal(new byte[] { 9 }, sidecar.Slots[original]);
    }

    private sealed class StaticOptionsMonitor<T>(T value) : Microsoft.Extensions.Options.IOptionsMonitor<T>

    {
        public T CurrentValue => value;
        public T Get(string? name) => value;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }
}

