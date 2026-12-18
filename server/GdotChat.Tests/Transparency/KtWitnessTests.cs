using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Transparency;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using NSec.Cryptography;

namespace GdotChat.Tests.Transparency;

/// <summary>Round 6 Part 6b API tests: KT witness cosignatures, checkpoints, server-info advertising, and fork detection.</summary>
[Collection("Integration")]
public sealed class KtWitnessTests
{
    private readonly GdotChatWebApplicationFactory _rootFactory;

    public KtWitnessTests(GdotChatWebApplicationFactory factory)
    {
        _rootFactory = factory;
    }

    private sealed record WitnessInfoItem(string Id, string PublicKey);
    private sealed record ServerInfoWitnessView(
        string ServerId,
        string KtPublicKey,
        List<WitnessInfoItem>? KtWitnesses,
        int KtWitnessQuorum);

    private static (Key Priv, string PubB64) NewWitnessKey()
    {
        var seed = RandomNumberGenerator.GetBytes(32);
        var key = Key.Import(SignatureAlgorithm.Ed25519, seed, KeyBlobFormat.RawPrivateKey);
        var pubB64 = Convert.ToBase64String(key.PublicKey.Export(KeyBlobFormat.RawPublicKey));
        return (key, pubB64);
    }

    private static SubmitKtCosignatureRequest SignHead(
        string witnessId,
        Key witnessKey,
        Guid serverId,
        KtTreeHeadDto head,
        long cosignedAt)
    {
        var root = Convert.FromBase64String(head.RootHashBase64);
        var msg = KtMessages.WitnessCosigMessage(serverId, head.TreeSize, root, head.IssuedAt, cosignedAt);
        var sig = SignatureAlgorithm.Ed25519.Sign(witnessKey, msg);
        return new SubmitKtCosignatureRequest(
            witnessId,
            head.TreeSize,
            head.RootHashBase64,
            head.IssuedAt,
            cosignedAt,
            Convert.ToBase64String(sig));
    }

    [Fact]
    public void WitnessCosigMessage_VerifiesValidAndRejectsTampering()
    {
        var (wKey, wPubB64) = NewWitnessKey();
        using var _ = wKey;
        var wPub = Convert.FromBase64String(wPubB64);
        var serverId = Guid.NewGuid();
        var root = RandomNumberGenerator.GetBytes(32);
        long size = 42, issuedAt = 1_700_000_000_000, cosignedAt = 1_700_000_010_000;
        var sig = SignatureAlgorithm.Ed25519.Sign(wKey, KtMessages.WitnessCosigMessage(serverId, size, root, issuedAt, cosignedAt));

        Assert.True(KtMessages.VerifyWitnessCosignature(wPub, serverId, size, root, issuedAt, cosignedAt, sig));
        Assert.False(KtMessages.VerifyWitnessCosignature(wPub, Guid.NewGuid(), size, root, issuedAt, cosignedAt, sig));
        Assert.False(KtMessages.VerifyWitnessCosignature(wPub, serverId, size + 1, root, issuedAt, cosignedAt, sig));
        Assert.False(KtMessages.VerifyWitnessCosignature(wPub, serverId, size, RandomNumberGenerator.GetBytes(32), issuedAt, cosignedAt, sig));
        Assert.False(KtMessages.VerifyWitnessCosignature(wPub, serverId, size, root, issuedAt, cosignedAt + 1, sig));
    }

    [Fact]
    public async Task Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork()
    {
        var (w1, w1Pub) = NewWitnessKey();
        var (w2, w2Pub) = NewWitnessKey();
        var (rogue, _) = NewWitnessKey();
        using var _1 = w1;
        using var _2 = w2;
        using var _3 = rogue;

        await using var host = _rootFactory.IdentityHost.WithWebHostBuilder(b =>
        {
            b.UseSetting("Kt:Witnesses:0:Id", "witness-alpha");
            b.UseSetting("Kt:Witnesses:0:PublicKey", w1Pub);
            b.UseSetting("Kt:Witnesses:1:Id", "witness-beta");
            b.UseSetting("Kt:Witnesses:1:PublicKey", w2Pub);
            b.UseSetting("Kt:WitnessQuorum", "2");
        });

        var (acct, _) = await IdentityApi.RegisterAsync(host);
        using var __ = acct;
        using var authed = await IdentityApi.AuthedClientAsync(host);
        using var anon = host.CreateClient();

        // 1. /v1/server/info advertises configured witnesses & quorum
        var info = (await anon.GetFromJsonAsync<ServerInfoWitnessView>("/v1/server/info"))!;
        Assert.NotNull(info.KtWitnesses);
        Assert.Equal(2, info.KtWitnesses!.Count);
        Assert.Equal(2, info.KtWitnessQuorum);
        var serverId = Guid.Parse(info.ServerId);

        // 2. Public head & consistency accessible to standalone witnesses
        var head = (await anon.GetFromJsonAsync<KtTreeHeadDto>("/v1/kt/public-head"))!;
        Assert.True(head.TreeSize >= 1);
        var cons = await anon.GetFromJsonAsync<KtConsistencyDto>($"/v1/kt/public-consistency?from=0&to={head.TreeSize}");
        Assert.NotNull(cons);

        // 3. Reject unknown witness & bad signature
        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var unknownReq = SignHead("witness-unknown", rogue, serverId, head, nowMs);
        var unknownRes = await anon.PostAsJsonAsync("/v1/witnesses/cosignatures", unknownReq);
        Assert.Equal(HttpStatusCode.BadRequest, unknownRes.StatusCode);

        var forgedReq = SignHead("witness-alpha", rogue, serverId, head, nowMs);
        var forgedRes = await anon.PostAsJsonAsync("/v1/witnesses/cosignatures", forgedReq);
        Assert.Equal(HttpStatusCode.BadRequest, forgedRes.StatusCode);

        // 4. Accept valid cosignatures from both configured witnesses
        var res1 = await anon.PostAsJsonAsync("/v1/witnesses/cosignatures", SignHead("witness-alpha", w1, serverId, head, nowMs));
        Assert.Equal(HttpStatusCode.OK, res1.StatusCode);
        var res2 = await anon.PostAsJsonAsync("/v1/witnesses/cosignatures", SignHead("witness-beta", w2, serverId, head, nowMs + 50));
        Assert.Equal(HttpStatusCode.OK, res2.StatusCode);

        // 5. /v1/kt/checkpoint bundles both verified cosignatures
        var cp = (await authed.GetFromJsonAsync<KtCheckpointDto>("/v1/kt/checkpoint"))!;
        Assert.Equal(head.TreeSize, cp.Head.TreeSize);
        Assert.Equal(head.RootHashBase64, cp.Head.RootHashBase64);
        Assert.Equal(2, cp.Cosignatures.Count);
        Assert.Contains(cp.Cosignatures, c => c.WitnessId == "witness-alpha");
        Assert.Contains(cp.Cosignatures, c => c.WitnessId == "witness-beta");

        // 6. /v1/kt/inclusion also bundles cosignatures for the head it proves against
        var inc = (await authed.GetFromJsonAsync<KtInclusionDto>($"/v1/kt/inclusion?userId={acct.AccountId}&version=1&treeSize={head.TreeSize}"))!;
        Assert.NotNull(inc.Cosignatures);
        Assert.Equal(2, inc.Cosignatures!.Count);

        // 7. A forked viewer sees a different root and receives zero witness cosignatures
        var forkHook = host.Services.GetRequiredService<KtForkHook>();
        var jwtPayload = authed.DefaultRequestHeaders.Authorization!.Parameter!.Split('.')[1].Replace('-', '+').Replace('_', '/');
        jwtPayload = jwtPayload.PadRight(jwtPayload.Length + (4 - jwtPayload.Length % 4) % 4, '=');
        using var meDoc = System.Text.Json.JsonDocument.Parse(Convert.FromBase64String(jwtPayload));
        var viewerId = Guid.Parse(meDoc.RootElement.GetProperty("sub").GetString()!);
        forkHook.Fork([viewerId]);
        try
        {
            var forkedCp = (await authed.GetFromJsonAsync<KtCheckpointDto>("/v1/kt/checkpoint"))!;
            Assert.NotEqual(head.RootHashBase64, forkedCp.Head.RootHashBase64);
            Assert.Empty(forkedCp.Cosignatures);
        }
        finally
        {
            forkHook.Reset([viewerId]);
        }
    }

    [Fact]
    public async Task ServerInfo_AllowsExplicitZeroQuorumForIntranet()
    {
        var (w1, w1Pub) = NewWitnessKey();
        using var _ = w1;
        await using var host = _rootFactory.IdentityHost.WithWebHostBuilder(b =>
        {
            b.UseSetting("Kt:Witnesses:0:Id", "lan-witness");
            b.UseSetting("Kt:Witnesses:0:PublicKey", w1Pub);
            b.UseSetting("Kt:WitnessQuorum", "0");
        });

        using var anon = host.CreateClient();
        var info = (await anon.GetFromJsonAsync<ServerInfoWitnessView>("/v1/server/info"))!;
        Assert.Equal(0, info.KtWitnessQuorum);
        Assert.Single(info.KtWitnesses!);
    }
}
