using Microsoft.AspNetCore.Mvc.Testing;
using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Transparency;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using NSec.Cryptography;

namespace GdotChat.Tests.Transparency;

/// <summary>Phase 1 step 5 API tests: KT log endpoints, STH signatures, atomic append, append-only.</summary>
[Collection("Integration")]
public sealed class KtLogTests
{
    /// <summary>Identity flag ON (MIK accounts, challenge login, no passwords).</summary>
    private readonly WebApplicationFactory<Program> _factory;

    public KtLogTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory.IdentityHost;
    }

    private static byte[] B(string s) => Convert.FromBase64String(s);

    private static bool SthValid(byte[] pub, KtTreeHeadDto h) =>
        SignatureAlgorithm.Ed25519.Verify(
            PublicKey.Import(SignatureAlgorithm.Ed25519, pub, KeyBlobFormat.RawPublicKey),
            KtMessages.SthMessage(h.TreeSize, B(h.RootHashBase64), h.IssuedAt),
            B(h.SignatureBase64));

    private async Task<byte[]> PublicKeyAsync()
    {
        using var c = _factory.CreateClient();
        return B((await c.GetFromJsonAsync<KtPublicKeyDto>("/v1/kt/public-key"))!.PublicKeyBase64);
    }

    [Fact]
    public async Task Head_IsSigned_AndRootMatchesStoredLeaves()
    {
        var (acct, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = acct;
        using var c = await IdentityApi.AuthedClientAsync(_factory);
        var head = (await c.GetFromJsonAsync<KtTreeHeadDto>("/v1/kt/head"))!;
        var pub = await PublicKeyAsync();
        Assert.True(SthValid(pub, head));
        var tampered = head with { TreeSize = head.TreeSize + 1 };
        Assert.False(SthValid(pub, tampered));

        using var scope = _factory.Services.CreateScope();
        var leaves = await IdentityApi.Db(scope).KtLeaves.AsNoTracking().OrderBy(l => l.LeafIndex)
            .Where(l => l.LeafIndex < head.TreeSize).Select(l => l.LeafHash).ToListAsync();
        Assert.Equal(head.TreeSize, leaves.Count);
        Assert.Equal(B(head.RootHashBase64), MerkleTree.Root(leaves));
        Assert.Equal(head.TreeSize, await IdentityApi.Db(scope).KtTreeHeads.CountAsync(h => h.TreeSize <= head.TreeSize));
    }

    [Fact]
    public async Task InclusionProof_ForEachVersion_VerifiesAgainstSignedHead()
    {
        var (acct, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = acct;
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, acct.SignMik(acct.Body(2, acct.Carried())))).StatusCode);
        using var c = await IdentityApi.AuthedClientAsync(_factory);
        var pub = await PublicKeyAsync();
        var lists = (await c.GetFromJsonAsync<List<StoredDeviceListDto>>($"/v1/accounts/{acct.AccountId}/device-lists"))!;
        foreach (var l in lists)
        {
            var inc = (await c.GetFromJsonAsync<KtInclusionDto>($"/v1/kt/inclusion?userId={acct.AccountId}&version={l.Version}"))!;
            Assert.True(SthValid(pub, inc.Head));
            Assert.Equal(inc.TreeSize, inc.Head.TreeSize);
            var leaf = KtMessages.LeafHash(acct.AccountId, l.Version, B(l.ListHashBase64), l.IssuedAt);
            Assert.True(MerkleTree.VerifyInclusion(inc.LeafIndex, inc.TreeSize, leaf, inc.AuditPathBase64.Select(B).ToList(), B(inc.Head.RootHashBase64)));
            // A different list hash (what a lying server would hand out) is not in the log.
            var other = KtMessages.LeafHash(acct.AccountId, l.Version, new byte[32], l.IssuedAt);
            Assert.False(MerkleTree.VerifyInclusion(inc.LeafIndex, inc.TreeSize, other, inc.AuditPathBase64.Select(B).ToList(), B(inc.Head.RootHashBase64)));
        }
        Assert.Equal(HttpStatusCode.NotFound, (await c.GetAsync($"/v1/kt/inclusion?userId={acct.AccountId}&version=99")).StatusCode);
    }

    [Fact]
    public async Task Consistency_BetweenOldAndNewHead_Verifies()
    {
        using var c = await IdentityApi.AuthedClientAsync(_factory);
        var (a1, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = a1;
        var old = (await c.GetFromJsonAsync<KtTreeHeadDto>("/v1/kt/head"))!;
        var (a2, _) = await IdentityApi.RegisterAsync(_factory);
        using var ___ = a2;
        var (a3, _) = await IdentityApi.RegisterAsync(_factory);
        using var ____ = a3;
        var now = (await c.GetFromJsonAsync<KtTreeHeadDto>("/v1/kt/head"))!;
        Assert.True(now.TreeSize >= old.TreeSize + 2);
        Assert.True(now.IssuedAt >= old.IssuedAt);
        var proof = (await c.GetFromJsonAsync<KtConsistencyDto>($"/v1/kt/consistency?from={old.TreeSize}&to={now.TreeSize}"))!;
        Assert.True(MerkleTree.VerifyConsistency(old.TreeSize, now.TreeSize, B(old.RootHashBase64), B(now.RootHashBase64), proof.ProofBase64.Select(B).ToList()));
        Assert.Equal(HttpStatusCode.BadRequest, (await c.GetAsync($"/v1/kt/consistency?from={now.TreeSize}&to={old.TreeSize}")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.GetAsync($"/v1/kt/consistency?from=0&to={now.TreeSize + 1000}")).StatusCode);
    }

    [Fact]
    public async Task KtReads_RequireAuth()
    {
        using var anon = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.GetAsync("/v1/kt/head")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.GetAsync("/v1/kt/consistency?from=0&to=0")).StatusCode);
    }

    [Fact]
    public async Task TestHooks_Are404_WithoutGdotTestHooks()
    {
        Assert.NotEqual("1", Environment.GetEnvironmentVariable("GDOT_TEST_HOOKS"));
        using var c = _factory.CreateClient();
        var r = await c.PostAsJsonAsync("/v1/test-hooks/kt/fork", new KtForkRequest([Guid.NewGuid()]));
        Assert.Equal(HttpStatusCode.NotFound, r.StatusCode);
    }

    [Fact]
    public void NoEndpoint_CanWriteOrDeleteTheLog()
    {
        var routes = _factory.Services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>().ToList();
        Assert.Contains(routes, e => e.RoutePattern.RawText == "v1/kt/head");
        foreach (var e in routes)
        {
            var methods = e.Metadata.GetMetadata<HttpMethodMetadata>()?.HttpMethods ?? [];
            var raw = e.RoutePattern.RawText ?? "";
            if (raw.StartsWith("v1/kt", StringComparison.OrdinalIgnoreCase))
                Assert.All(methods, m => Assert.Equal("GET", m));
            Assert.DoesNotContain("DELETE", methods.Where(_ => raw.Contains("kt", StringComparison.OrdinalIgnoreCase) || raw.Contains("device-lists")));
        }
    }

    [Fact]
    public async Task LogTables_RejectUpdateDeleteTruncate()
    {
        var (acct, _) = await IdentityApi.RegisterAsync(_factory);
        using var __ = acct;
        using var scope = _factory.Services.CreateScope();
        var db = IdentityApi.Db(scope);
        var id = acct.AccountId;
        foreach (var sql in new[]
                 {
                     $"UPDATE kt_leaves SET \"ListVersion\" = 7 WHERE \"UserId\" = '{id}'",
                     $"DELETE FROM kt_leaves WHERE \"UserId\" = '{id}'",
                     "UPDATE kt_tree_heads SET \"IssuedAtMs\" = 0",
                     "DELETE FROM kt_tree_heads",
                     "TRUNCATE kt_leaves",
                     "TRUNCATE kt_tree_heads",
                 })
        {
            var e = await Assert.ThrowsAnyAsync<Exception>(() => db.Database.ExecuteSqlRawAsync(sql));
            Assert.Contains("append-only", e.Message);
        }
        Assert.True(await db.KtLeaves.AnyAsync(l => l.UserId == id));
    }

    /// <summary>Fault injection: the KT append fails after writing its rows → the list, devices and leaf all roll back.</summary>
    [Fact]
    public async Task Append_IsAtomicWithListInsert_FaultInjection()
    {
        using var faulty = _factory.WithWebHostBuilder(b => b.ConfigureTestServices(s =>
            s.AddScoped<IKtLog>(sp => new FailAfterAppendKtLog(sp.GetRequiredService<IKtService>()))));

        // Registration (v1) fails → no trace.
        using var acct = new KitAccount();
        var (v1, phone) = acct.Genesis();
        using (var c = faulty.CreateClient())
        {
            var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v1, phone));
            Assert.Equal(HttpStatusCode.InternalServerError, r.StatusCode);
        }
        using (var scope = _factory.Services.CreateScope())
        {
            var db = IdentityApi.Db(scope);
            Assert.False(await db.Users.AnyAsync(u => u.Id == acct.AccountId));
            Assert.False(await db.Devices.AnyAsync(d => d.Id == phone.Id));
            Assert.False(await db.DeviceLists.AnyAsync(l => l.UserId == acct.AccountId));
            Assert.False(await db.KtLeaves.AnyAsync(l => l.UserId == acct.AccountId));
        }

        // A later version fails → still at v1, nothing of v2 visible, and the log stays dense.
        var (ok, _) = await IdentityApi.RegisterAsync(_factory);
        using var ___ = ok;
        var b = ok.NewPhone();
        var v2 = ok.SignMik(ok.Body(2, [.. ok.Carried(), ok.Entry(b, ok.MikCert(b), 2)]));
        using (var c = faulty.CreateClient())
            Assert.Equal(HttpStatusCode.InternalServerError, (await IdentityApi.SubmitAsync(c, ok.AccountId, v2, b.Bundle())).StatusCode);
        using (var scope = _factory.Services.CreateScope())
        {
            var db = IdentityApi.Db(scope);
            Assert.Equal(1, (await db.Users.AsNoTracking().SingleAsync(u => u.Id == ok.AccountId)).CurrentDeviceListVersion);
            Assert.False(await db.Devices.AnyAsync(d => d.Id == b.Id));
            Assert.Equal(1, await db.DeviceLists.CountAsync(l => l.UserId == ok.AccountId));
            Assert.Equal(1, await db.KtLeaves.CountAsync(l => l.UserId == ok.AccountId));
            var max = await db.KtLeaves.MaxAsync(l => l.LeafIndex);
            Assert.Equal(max + 1, await db.KtLeaves.CountAsync());
        }
        // The same v2 then goes through on a healthy host.
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, ok, v2, b.Bundle())).StatusCode);
    }

    private sealed class FailAfterAppendKtLog(IKtService inner) : IKtLog
    {
        public async Task AppendAsync(Guid userId, long version, byte[] listHash, long issuedAtMs, CancellationToken ct = default)
        {
            await inner.AppendAsync(userId, version, listHash, issuedAtMs, ct);
            throw new InvalidOperationException("injected fault after KT append");
        }
    }
}
