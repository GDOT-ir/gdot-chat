using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Tests.Helpers;
using GdotChat.Tests.Identity;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using System.Globalization;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-84: Deterministic seeded fuzz tests for GroupMembershipCodec and S2S group sync endpoint.
/// Fixed seed in CI (20261226); override with GDOT_FUZZ_SEED for exploration.
/// </summary>
public sealed class GroupMembershipFuzzTests : IClassFixture<GdotChatWebApplicationFactory>
{
    private static readonly JsonSerializerOptions JsonOpts = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true };
    private readonly GdotChatWebApplicationFactory _baseFactory;

    public GroupMembershipFuzzTests(GdotChatWebApplicationFactory baseFactory) => _baseFactory = baseFactory;

    private sealed class FuzzStubResolver(KitAccount acct, SignedDeviceList list) : GdotChat.Application.Federation.IRemoteDeviceListResolver
    {
        public Task<GdotChat.Application.Federation.DeviceListResolutionResult> ResolveAsync(Guid userId, string serverDomain, CancellationToken ct = default) =>
            Task.FromResult(userId == acct.AccountId && serverDomain == "fuzz-peer.test"
                ? GdotChat.Application.Federation.DeviceListResolutionResult.Success([new GdotChat.Application.Federation.ResolvedDeviceList(1, list.List.IssuedAt, DeviceListHashing.ListHash(list.Body), list.Body, list.List)])
                : GdotChat.Application.Federation.DeviceListResolutionResult.Fail(404, "NOT_FOUND"));
    }

    private static int GetSeed() =>
        int.TryParse(Environment.GetEnvironmentVariable("GDOT_FUZZ_SEED"), out var s) ? s : 20261226;

    private static byte[] MutateFrame(Random rng, byte[] baseline, int kind)
    {
        var copy = baseline.ToArray();
        return kind switch
        {
            0 => copy.Length > 1 ? copy[..rng.Next(0, copy.Length)] : [], // truncate
            1 => [.. copy, (byte)rng.Next(0, 256)], // trailing junk
            2 => MutateFlip(rng, copy), // random bit flip
            3 => new byte[rng.Next(0, 64)].Tap(b => rng.NextBytes(b)), // random garbage
            _ => copy,
        };
    }

    private static byte[] MutateFlip(Random rng, byte[] buf)
    {
        if (buf.Length == 0) return buf;
        buf[rng.Next(0, buf.Length)] ^= (byte)(1 << rng.Next(0, 8));
        return buf;
    }

    private static bool IsCleanDecoderError(Exception ex) =>
        ex is ArgumentException or FormatException or InvalidOperationException or EndOfStreamException;

    private static bool RunCodecFuzz(int seed, int iterations, Func<byte[], object> decode)
    {
        var rng = new Random(seed);
        var gid = Guid.NewGuid(); var uid = Guid.NewGuid(); var did = Guid.NewGuid();
        var baseline = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            gid, 1, new byte[32], GroupMembershipCodec.Op.Genesis, uid, did, 1,
            [new GroupMembershipCodec.MemberPin(uid, GroupMembershipCodec.Role.Admin, SHA256.HashData([1]), "fuzz.test")],
            null, null, null));
        for (var i = 0; i < iterations; i++)
        {
            var mutated = MutateFrame(rng, baseline, i % 4);
            try { _ = decode(mutated); }
            catch (Exception ex) when (IsCleanDecoderError(ex)) { }
            catch (Exception) { return false; }
        }
        return true;
    }

    [Fact]
    public void Sec84_SelfTest_DetectsBrokenDecoderAndCoversAllMutationClasses()
    {
        var seed = GetSeed();
        Assert.False(RunCodecFuzz(seed, 16, _ => throw new IndexOutOfRangeException("synthetic boom")));
        Assert.True(RunCodecFuzz(seed, 16, raw => GroupMembershipCodec.Decode(raw)));
    }

    [Fact]
    public void Sec84_GroupMembershipCodec_SeededFuzzProducesNoUnhandledExceptions()
    {
        var seed = GetSeed();
        Assert.True(RunCodecFuzz(seed, 500, raw => GroupMembershipCodec.Decode(raw)), $"Seed {seed} crashed Decode.");
        Assert.True(RunCodecFuzz(seed, 250, raw => GroupMembershipCodec.DecodeSigned(raw)), $"Seed {seed} crashed DecodeSigned.");
    }

    [Fact]
    public async Task Sec73_SyncGroupEndpoint_SeededSignatureBitFlipFuzzRejectsAllMutations()
    {
        var seed = GetSeed();
        var rng = new Random(seed);
        var peerSeed = SHA256.HashData(Encoding.UTF8.GetBytes("sec84-peer"));
        using var peerSigner = new Ed25519FederationSigner(peerSeed);
        var serverSeed = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes("sec84-server")));
        var adminAcct = new KitAccount();
        var adminPhone = adminAcct.NewPhone();
        var adminList = adminAcct.SignMik(adminAcct.Body(1, [adminAcct.Entry(adminPhone, adminAcct.MikCert(adminPhone), 1)]));
        await using var factory = _baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Federation:Enabled", "true");
            b.UseSetting("Federation:ServerDomain", "fuzz-local.test");
            b.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            b.UseSetting("Federation:AllowPrivateAddresses", "true");
            b.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            b.UseSetting("Federation:Peers:0:Domain", "fuzz-peer.test");
            b.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5993");
            b.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(peerSigner.PublicKey));
            b.UseSetting("Federation:Peers:0:Enabled", "true");
            b.ConfigureServices(services =>
            {
                services.RemoveAll<GdotChat.Application.Federation.IRemoteDeviceListResolver>();
                services.AddSingleton<GdotChat.Application.Federation.IRemoteDeviceListResolver>(new FuzzStubResolver(adminAcct, adminList));
            });
        });
        using var c = factory.CreateClient();
        var localUser = await c.RegisterAsync(TestData.CreateRegisterRequest($"f_{Guid.NewGuid():N}"[..16]));
        var (localAcct, _) = HttpClientExtensions.KitFor(localUser.DeviceId);
        var groupId = Guid.NewGuid(); var adminId = adminAcct.AccountId; var adminDev = adminPhone.Id;
        var body = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis, adminId, adminDev, 1,
            [
                new GroupMembershipCodec.MemberPin(adminId, GroupMembershipCodec.Role.Admin, adminAcct.MikPublic, "fuzz-peer.test"),
                new GroupMembershipCodec.MemberPin(localUser.UserId, GroupMembershipCodec.Role.Member, localAcct.MikPublic, "fuzz-local.test"),
            ], null, null, null));
        var realSig = adminPhone.SignP256(GroupMembershipCodec.SigMessage(body));

        for (var i = 0; i < 10; i++)
        {
            var flipped = MutateFlip(rng, realSig.ToArray());
            var json = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "fuzz-peer.test", null,
                [new FederatedGroupMemberRouteDto(localUser.UserId, "fuzz-local.test", "member", true)],
                [new FederatedGroupOpDto(1, Convert.ToBase64String(body), Convert.ToBase64String(flipped), adminId, adminDev, DateTimeOffset.UtcNow)]), JsonOpts);
            var bytes = Encoding.UTF8.GetBytes(json);
            var path = $"/v1/s2s/groups/{groupId}/sync";
            var signed = S2SRequestSigner.Sign(peerSigner, "POST", path, bytes, "fuzz-peer.test", "fuzz-local.test");
            using var req = new HttpRequestMessage(HttpMethod.Post, path);
            req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
            req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
            req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(CultureInfo.InvariantCulture));
            req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
            req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
            req.Content = new StringContent(json, Encoding.UTF8, "application/json");
            var resp = await c.SendAsync(req);
            Assert.True(resp.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Forbidden, $"SEC-73 fuzz seed={seed} iter={i} accepted bit-flipped signature: {resp.StatusCode}");
        }
    }
}

file static class FuzzByteExtensions
{
    public static byte[] Tap(this byte[] arr, Action<byte[]> fn) { fn(arr); return arr; }
}
