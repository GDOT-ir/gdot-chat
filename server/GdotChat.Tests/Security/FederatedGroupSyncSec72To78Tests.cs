using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Helpers;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using NSec.Cryptography;

namespace GdotChat.Tests.Security;

public sealed class FederatedGroupSyncSec72To78Tests : IClassFixture<GdotChatWebApplicationFactory>
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederatedGroupSyncSec72To78Tests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class MutableOptionsMonitor<T>(T current) : IOptionsMonitor<T>
    {
        public T CurrentValue => current;
        public T Get(string? name) => current;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    private sealed class FakeFedHttpClient(Func<string, HttpMethod, string, Task<S2SHttpResult>> handler) : IFederationHttpClient
    {
        public int CallCount { get; private set; }

        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            string? jsonBody = null,
            string? idempotencyKey = null,
            CancellationToken ct = default)
        {
            CallCount++;
            return handler(targetPeerDomain, method, pathAndQuery);
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            throw new NotSupportedException();

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    private sealed class StaticPeerRegistry(params FederationPeerConfig[] peers) : IFederationPeerRegistry
    {
        public FederationPeerConfig? GetEnabledPeer(string domain) =>
            peers.FirstOrDefault(p => p.Enabled && string.Equals(p.Domain, domain, StringComparison.OrdinalIgnoreCase));
        public IReadOnlyList<FederationPeerConfig> GetEnabledPeers() => peers.Where(p => p.Enabled).ToList();
        public bool IsPeerEnabled(string domain) => GetEnabledPeer(domain) is not null;
        public void RevokePeer(string domain) { }
        public void RestorePeer(string domain) { }
    }

    private sealed class StubRateLimiter(bool allow = true) : IPeerRateLimiter
    {
        public bool TryAcquire(string peerDomain, int maxPerMinute, DateTimeOffset? now = null) => allow;
    }

    private sealed class StubRemoteResolver(Func<Guid, string, DeviceListResolutionResult> handler) : IRemoteDeviceListResolver
    {
        public Task<DeviceListResolutionResult> ResolveAsync(Guid userId, string serverDomain, CancellationToken ct = default) =>
            Task.FromResult(handler(userId, serverDomain));
    }

    private static StoredDeviceListDto ToDto(SignedDeviceList s) => new(
        s.List.Version,
        Convert.ToBase64String(DeviceListHashing.ListHash(s.Body)),
        KitAccount.B64(s),
        s.List.IssuedAt);

    private static ResolvedDeviceList ToResolved(SignedDeviceList s) => new(
        s.List.Version,
        s.List.IssuedAt,
        DeviceListHashing.ListHash(s.Body),
        s.Body,
        s.List);

    private static FederatedGroupOpDto SignOp(Guid groupId, int epoch, byte[] body, KitAccount acct, KitDevice dev) => new(
        epoch,
        Convert.ToBase64String(body),
        Convert.ToBase64String(dev.SignP256(GroupMembershipCodec.SigMessage(body))),
        acct.AccountId,
        dev.Id,
        DateTimeOffset.UtcNow);

    [Fact]
    public async Task Sec73_RemoteDeviceListResolver_FetchesVerifiesAndCachesChain()
    {
        using var acct = new KitAccount();
        var phone1 = acct.NewPhone();
        var phone2 = acct.NewPhone();
        var v1 = acct.SignMik(acct.Body(1, [acct.Entry(phone1, acct.MikCert(phone1), 1)]));
        acct.Accept(v1);
        var v2 = acct.SignMik(acct.Body(2, [
            acct.Entry(phone1, acct.MikCert(phone1), 1),
            acct.Entry(phone2, acct.MikCert(phone2), 2),
        ]));

        // Good chain v1 -> v2 fetches once and caches within TTL
        var payload = JsonSerializer.Serialize(new S2SDeviceListsResponse(
            acct.AccountId, "peer.test", [ToDto(v1), ToDto(v2)], false), JsonOpts);
        var http = new FakeFedHttpClient((_, _, _) => Task.FromResult(new S2SHttpResult(true, 200, payload)));
        var opts = new MutableOptionsMonitor<FederationOptions>(new FederationOptions
        {
            Enabled = true,
            ServerDomain = "local.test",
            Peers = [new FederationPeerConfig { Domain = "peer.test", BaseUrl = "http://127.0.0.1:9", Enabled = true }],
        });
        var resolver = new RemoteDeviceListResolver(
            opts,
            new StaticPeerRegistry(opts.CurrentValue.Peers[0]),
            http,
            new StubRateLimiter(true),
            NullLogger<RemoteDeviceListResolver>.Instance,
            cacheTtl: TimeSpan.FromMinutes(5));

        var first = await resolver.ResolveAsync(acct.AccountId, "peer.test");
        var second = await resolver.ResolveAsync(acct.AccountId, "peer.test");
        Assert.True(first.Ok);
        Assert.True(second.Ok);
        Assert.Equal(2, first.Lists!.Count);
        Assert.Equal(1, http.CallCount); // second call served from cache

        // Tampered v2 (wrong listHash) rejected and not cached
        var badDto = ToDto(v2) with { ListHashBase64 = Convert.ToBase64String(new byte[32]) };
        var badPayload = JsonSerializer.Serialize(new S2SDeviceListsResponse(
            acct.AccountId, "peer.test", [ToDto(v1), badDto], false), JsonOpts);
        var badResolver = new RemoteDeviceListResolver(
            opts,
            new StaticPeerRegistry(opts.CurrentValue.Peers[0]),
            new FakeFedHttpClient((_, _, _) => Task.FromResult(new S2SHttpResult(true, 200, badPayload))),
            new StubRateLimiter(true),
            NullLogger<RemoteDeviceListResolver>.Instance);
        var badRes = await badResolver.ResolveAsync(acct.AccountId, "peer.test");
        Assert.False(badRes.Ok);
        Assert.Equal(400, badRes.StatusCode);

        // Pinned KT public key: missing KT proof fails closed
        using var ktKey = Key.Create(SignatureAlgorithm.Ed25519);
        var ktPeer = new FederationPeerConfig
        {
            Domain = "peer.test",
            BaseUrl = "http://127.0.0.1:9",
            Enabled = true,
            KtPublicKey = Convert.ToBase64String(ktKey.PublicKey.Export(KeyBlobFormat.RawPublicKey)),
        };
        var ktMissingRes = RemoteDeviceListResolver.VerifyChain(acct.AccountId, [ToDto(v1), ToDto(v2)], null, null, ktPeer);
        Assert.False(ktMissingRes.Ok);
        Assert.Equal("INVALID_REMOTE_KT_PROOF", ktMissingRes.ErrorCode);

        // Valid KT inclusion proof passes when KtPublicKey is pinned
        var v2Hash = DeviceListHashing.ListHash(v2.Body);
        var leaf = KtMessages.LeafHash(acct.AccountId, 2, v2Hash, v2.List.IssuedAt);
        var root = leaf; // treeSize == 1
        var sthSig = SignatureAlgorithm.Ed25519.Sign(ktKey, KtMessages.SthMessage(1, root, v2.List.IssuedAt));
        var inclusion = new KtInclusionDto(
            0, 1, v2.List.IssuedAt, Convert.ToBase64String(v2Hash), [],
            new KtTreeHeadDto(1, Convert.ToBase64String(root), v2.List.IssuedAt, Convert.ToBase64String(sthSig)));
        var ktOk = RemoteDeviceListResolver.VerifyChain(acct.AccountId, [ToDto(v1), ToDto(v2)], inclusion, null, ktPeer);
        Assert.True(ktOk.Ok);

        // Offline peer -> clean 503
        var offlineResolver = new RemoteDeviceListResolver(
            opts,
            new StaticPeerRegistry(opts.CurrentValue.Peers[0]),
            new FakeFedHttpClient((_, _, _) => throw new HttpRequestException("peer down")),
            new StubRateLimiter(true),
            NullLogger<RemoteDeviceListResolver>.Instance);
        var offRes = await offlineResolver.ResolveAsync(acct.AccountId, "peer.test");
        Assert.False(offRes.Ok);
        Assert.Equal(503, offRes.StatusCode);
        Assert.Equal("REMOTE_DEVICE_LIST_UNAVAILABLE", offRes.ErrorCode);

        // Disabled peer -> 403
        var disRes = await offlineResolver.ResolveAsync(acct.AccountId, "unknown.test");
        Assert.False(disRes.Ok);
        Assert.Equal(403, disRes.StatusCode);

        // Rate limited peer -> 429
        var rlResolver = new RemoteDeviceListResolver(
            opts,
            new StaticPeerRegistry(opts.CurrentValue.Peers[0]),
            http,
            new StubRateLimiter(false),
            NullLogger<RemoteDeviceListResolver>.Instance);
        var rlRes = await rlResolver.ResolveAsync(acct.AccountId, "peer.test");
        Assert.False(rlRes.Ok);
        Assert.Equal(429, rlRes.StatusCode);
    }

    [Fact]
    public async Task Sec73_Verifier_AcceptsValidChain_AndRejectsAllInvalidCases_Transactionally()
    {
        using var admin = new KitAccount();
        var adminPhone = admin.NewPhone();
        var adminV1 = admin.SignMik(admin.Body(1, [admin.Entry(adminPhone, admin.MikCert(adminPhone), 1)]));
        admin.Accept(adminV1);
        var adminRevokedPhone = admin.NewPhone();
        var adminV2 = admin.SignMik(admin.Body(2, [
            admin.Entry(adminPhone, admin.MikCert(adminPhone), 1),
            admin.Entry(adminRevokedPhone, admin.MikCert(adminRevokedPhone), 2),
        ]));
        admin.Accept(adminV2);
        var adminV3 = admin.SignMik(admin.Body(3,
            [admin.Entry(adminPhone, admin.MikCert(adminPhone), 1)],
            removed: [new RemovedDevice(adminRevokedPhone.Id, RemovalReason.REVOKE)]));

        using var peerMember = new KitAccount();
        var memberPhone = peerMember.NewPhone();
        var memberV1 = peerMember.SignMik(peerMember.Body(1, [peerMember.Entry(memberPhone, peerMember.MikCert(memberPhone), 1)]));

        using var thirdUser = new KitAccount();
        var thirdPhone = thirdUser.NewPhone();
        var thirdV1 = thirdUser.SignMik(thirdUser.Body(1, [thirdUser.Entry(thirdPhone, thirdUser.MikCert(thirdPhone), 1)]));

        var remoteLists = new Dictionary<(Guid, string), DeviceListResolutionResult>
        {
            [(admin.AccountId, "peer.test")] = DeviceListResolutionResult.Success([ToResolved(adminV1), ToResolved(adminV2), ToResolved(adminV3)]),
            [(peerMember.AccountId, "peer.test")] = DeviceListResolutionResult.Success([ToResolved(memberV1)]),
            [(thirdUser.AccountId, "peer.test")] = DeviceListResolutionResult.Success([ToResolved(thirdV1)]),
        };
        var resolver = new StubRemoteResolver((uid, dom) =>
            remoteLists.TryGetValue((uid, dom), out var r) ? r : DeviceListResolutionResult.Fail(503, "REMOTE_DEVICE_LIST_UNAVAILABLE"));

        await using var scope = _baseFactory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var clock = IdentityClock.System;

        var groupId = Guid.NewGuid();
        var genBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            admin.AccountId, adminPhone.Id, 1,
            [
                new GroupMembershipCodec.MemberPin(admin.AccountId, GroupMembershipCodec.Role.Admin, admin.MikPublic, "peer.test"),
                new GroupMembershipCodec.MemberPin(peerMember.AccountId, GroupMembershipCodec.Role.Member, peerMember.MikPublic, "peer.test"),
            ], null, null, null));
        var genHash = GroupMembershipCodec.Hash(genBody);

        var addBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 2, genHash, GroupMembershipCodec.Op.Add,
            admin.AccountId, adminPhone.Id, 1,
            null, thirdUser.AccountId, thirdUser.MikPublic, null, "peer.test"));

        // 1. Good multi-op chain passes
        var okRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, genBody, admin, adminPhone), SignOp(groupId, 2, addBody, admin, adminPhone)],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.True(okRes.Ok, okRes.ErrorCode + ":" + okRes.Detail);
        Assert.Equal(2, okRes.State.Epoch);
        Assert.Equal(3, okRes.State.Members.Count);

        // 2. Bad signature rejected (batch rollback: valid genesis + bad op 2 -> fail, zero writes)
        var badSigOp = SignOp(groupId, 2, addBody, admin, adminPhone);
        var flipped = Convert.FromBase64String(badSigOp.SignatureBase64);
        flipped[0] ^= 0xFF;
        badSigOp = badSigOp with { SignatureBase64 = Convert.ToBase64String(flipped) };
        var badSigRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, genBody, admin, adminPhone), badSigOp],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(badSigRes.Ok);
        Assert.Equal("INVALID_MEMBERSHIP_SIGNATURE", badSigRes.ErrorCode);
        Assert.Equal(0, await db.GroupMembershipOps.CountAsync(o => o.GroupId == groupId));

        // 3. Wrong signer device (not in signer's device list)
        var wrongDevOp = SignOp(groupId, 2, addBody, admin, adminPhone) with { SignerDeviceId = Guid.NewGuid() };
        var wrongDevRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, genBody, admin, adminPhone), wrongDevOp],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(wrongDevRes.Ok);
        Assert.Equal("MEMBERSHIP_OP_FIELD_MISMATCH", wrongDevRes.ErrorCode);

        // 4. Revoked device (active in v2, revoked in v3)
        var revokedAddBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 2, genHash, GroupMembershipCodec.Op.Add,
            admin.AccountId, adminRevokedPhone.Id, 2,
            null, thirdUser.AccountId, thirdUser.MikPublic, null, "peer.test"));
        var revokedRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, genBody, admin, adminPhone), SignOp(groupId, 2, revokedAddBody, admin, adminRevokedPhone)],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(revokedRes.Ok);
        Assert.Equal("SIGNER_DEVICE_REVOKED", revokedRes.ErrorCode);

        // 5. Non-admin add
        var nonAdminAdd = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 2, genHash, GroupMembershipCodec.Op.Add,
            peerMember.AccountId, memberPhone.Id, 1,
            null, thirdUser.AccountId, thirdUser.MikPublic, null, "peer.test"));
        var nonAdminRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, genBody, admin, adminPhone), SignOp(groupId, 2, nonAdminAdd, peerMember, memberPhone)],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(nonAdminRes.Ok);
        Assert.Equal(403, nonAdminRes.StatusCode);

        // 6. Epoch gap
        var gapBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 3, genHash, GroupMembershipCodec.Op.Add,
            admin.AccountId, adminPhone.Id, 1,
            null, thirdUser.AccountId, thirdUser.MikPublic, null, "peer.test"));
        var gapRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, genBody, admin, adminPhone), SignOp(groupId, 3, gapBody, admin, adminPhone)],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(gapRes.Ok);
        Assert.Equal("INVALID_MEMBERSHIP_CHAIN", gapRes.ErrorCode);

        // 7. PrevHash mismatch
        var badPrev = new byte[32];
        badPrev[0] = 0xAA;
        var prevBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 2, badPrev, GroupMembershipCodec.Op.Add,
            admin.AccountId, adminPhone.Id, 1,
            null, thirdUser.AccountId, thirdUser.MikPublic, null, "peer.test"));
        var prevRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, genBody, admin, adminPhone), SignOp(groupId, 2, prevBody, admin, adminPhone)],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(prevRes.Ok);
        Assert.Equal("INVALID_MEMBERSHIP_CHAIN", prevRes.ErrorCode);

        // 8. Offline remote peer -> clean 503
        var offRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, genBody, admin, adminPhone)],
            new StubRemoteResolver((_, _) => DeviceListResolutionResult.Fail(503, "REMOTE_DEVICE_LIST_UNAVAILABLE")),
            clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(offRes.Ok);
        Assert.Equal(503, offRes.StatusCode);

        // 9. SEC-72: v1 genesis (no ServerDomain) rejected for federated group
        var v1Body = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            admin.AccountId, adminPhone.Id, 1,
            [new GroupMembershipCodec.MemberPin(admin.AccountId, GroupMembershipCodec.Role.Admin, admin.MikPublic)],
            null, null, null));
        var v1Res = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, v1Body, admin, adminPhone)],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(v1Res.Ok);
        Assert.Equal("GENESIS_V2_REQUIRED", v1Res.ErrorCode);

        // 10. SEC-72: creator ServerDomain != homeDomain rejected 403
        var spoofDomBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            admin.AccountId, adminPhone.Id, 1,
            [new GroupMembershipCodec.MemberPin(admin.AccountId, GroupMembershipCodec.Role.Admin, admin.MikPublic, "evil.test")],
            null, null, null));
        var spoofDomRes = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db, groupId, "local.test", "peer.test",
            [SignOp(groupId, 1, spoofDomBody, admin, adminPhone)],
            resolver, clock, requireGenesisForNewGroup: true, CancellationToken.None);
        Assert.False(spoofDomRes.Ok);
        Assert.Equal(403, spoofDomRes.StatusCode);
    }

    [Fact]
    public void Sec67_NoDisableTriggerOutsideMigrations()
    {
        var serverRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", ".."));
        var violations = new List<string>();
        foreach (var file in Directory.EnumerateFiles(serverRoot, "*.cs", SearchOption.AllDirectories))
        {
            var norm = file.Replace('\\', '/');
            if (norm.Contains("/obj/", StringComparison.Ordinal) ||
                norm.Contains("/bin/", StringComparison.Ordinal) ||
                norm.Contains("/Migrations/", StringComparison.Ordinal) ||
                norm.Contains("/GdotChat.Tests/", StringComparison.Ordinal))
            {
                continue;
            }
            var content = File.ReadAllText(file);
            if (content.Contains("DISABLE TRIGGER", StringComparison.OrdinalIgnoreCase) ||
                content.Contains("session_replication_role", StringComparison.OrdinalIgnoreCase) ||
                System.Text.RegularExpressions.Regex.IsMatch(content, @"\bALTER\s+TABLE\b[\s\S]{0,160}?\bTRIGGER\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            {
                violations.Add(Path.GetRelativePath(serverRoot, file));
            }
        }
        Assert.Empty(violations);
    }

    [Fact]
    public void Sec73_PurgeUnverifiedFederatedGroupOps_MigrationExistsAndIsRegistered()
    {
        var asm = typeof(GdotChat.Infrastructure.Persistence.AppDbContext).Assembly;
        var migType = asm.GetType("GdotChat.Infrastructure.Persistence.Migrations._20261226185500_PurgeUnverifiedFederatedGroupOps");
        Assert.NotNull(migType);
        var attr = migType!.GetCustomAttributes(typeof(Microsoft.EntityFrameworkCore.Migrations.MigrationAttribute), false)
            .Cast<Microsoft.EntityFrameworkCore.Migrations.MigrationAttribute>()
            .SingleOrDefault();
        Assert.Equal("20261226185500_PurgeUnverifiedFederatedGroupOps", attr?.Id);

        var serverRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", ".."));
        var migPath = Path.Combine(serverRoot, "GdotChat.Infrastructure", "Persistence", "Migrations", "20261226185500_PurgeUnverifiedFederatedGroupOps.cs");
        var sql = File.ReadAllText(migPath);
        Assert.Contains("DISABLE TRIGGER group_membership_ops_append_only", sql, StringComparison.Ordinal);
        Assert.Contains("DELETE FROM group_membership_ops", sql, StringComparison.Ordinal);
        Assert.Contains("federated_group_routes", sql, StringComparison.Ordinal);
        Assert.Contains("ENABLE TRIGGER group_membership_ops_append_only", sql, StringComparison.Ordinal);
    }

    [Fact]
    public void Sec78_FederationInboundCaps_RejectAllOverCapPayloads()
    {
        var members = Enumerable.Range(0, FederationInboundCaps.MaxSyncMembers + 1)
            .Select(_ => new FederatedGroupMemberRouteDto(Guid.NewGuid(), "peer.test", "member", true)).ToList();
        Assert.False(FederationInboundCaps.CheckSyncCaps(members, []).Ok);

        var ops = Enumerable.Range(0, FederationInboundCaps.MaxSyncOps + 1)
            .Select(i => new FederatedGroupOpDto(i + 1, "AA==", "AA==", Guid.NewGuid(), Guid.NewGuid(), DateTimeOffset.UtcNow)).ToList();
        Assert.False(FederationInboundCaps.CheckSyncCaps([], ops).Ok);

        var envs = Enumerable.Range(0, FederationInboundCaps.MaxGroupEnvelopes + 1).Select(i => i).ToList();
        Assert.False(FederationInboundCaps.CheckMessageCaps(envs).Ok);

        var routes = Enumerable.Range(0, FederationInboundCaps.MaxRouteAnnouncements + 1)
            .Select(_ => new S2SRouteEntryDto("d.test", 1, ["a.test"])).ToList();
        Assert.False(FederationInboundCaps.CheckRouteAnnouncementCaps(routes).Ok);

        var badPath = new[] { new S2SRouteEntryDto("d.test", 7, Enumerable.Range(0, FederationInboundCaps.MaxPathDomains + 1).Select(i => $"h{i}.test").ToList()) };
        Assert.False(FederationInboundCaps.CheckRouteAnnouncementCaps(badPath).Ok);

        var badVisited = Enumerable.Range(0, FederationInboundCaps.MaxVisitedDomains + 1).Select(i => $"v{i}.test").ToList();
        Assert.False(FederationInboundCaps.CheckRelayOuterCaps(badVisited).Ok);
    }

    [Fact]
    public void Sec83_TestP256Signer_ProducesValidIeeeP1363Signature()
    {
        using var signer = new TestP256Signer();
        var msg = Encoding.UTF8.GetBytes("gdot-p256-self-test");
        var sig = signer.Sign(msg);
        Assert.Equal(64, sig.Length);
        Assert.Equal(65, signer.PublicKeyBytes.Length);
        Assert.True(DeviceListSignatures.VerifyP256(signer.PublicKeyBytes, msg, sig));
        sig[0] ^= 1;
        Assert.False(DeviceListSignatures.VerifyP256(signer.PublicKeyBytes, msg, sig));
    }

    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public List<(LogLevel Level, string Message)> Entries { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            Entries.Add((logLevel, formatter(state, exception)));
    }

    [Fact]
    public async Task Sec73_GetUserDeviceLists_EnforcesSharedGroupAndIndistinguishable404()
    {
        using var goodPeer = new GdotChat.Application.Federation.Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var otherPeer = new GdotChat.Application.Federation.Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var serverSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        var rateLimiter = new PeerRateLimiter();

        await using var factory = _baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Federation:Enabled", "true");
            b.UseSetting("Federation:ServerDomain", "dl-local.test");
            b.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            b.UseSetting("Federation:AllowPrivateAddresses", "true");
            b.UseSetting("Federation:DefaultPeerRateLimitPerMinute", "3");
            b.UseSetting("Federation:Peers:0:Domain", "dl-good.test");
            b.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5991");
            b.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(goodPeer.PublicKey));
            b.UseSetting("Federation:Peers:0:Enabled", "true");
            b.UseSetting("Federation:Peers:1:Domain", "dl-other.test");
            b.UseSetting("Federation:Peers:1:BaseUrl", "http://127.0.0.1:5992");
            b.UseSetting("Federation:Peers:1:PublicKeyBase64", Convert.ToBase64String(otherPeer.PublicKey));
            b.UseSetting("Federation:Peers:1:Enabled", "true");
            b.ConfigureServices(s =>
            {
                s.RemoveAll<IPeerRateLimiter>();
                s.AddSingleton<IPeerRateLimiter>(rateLimiter);
            });
        });

        using var c = factory.CreateClient();
        var sharedUser = await c.RegisterAsync(TestData.CreateRegisterRequest($"s_{Guid.NewGuid():N}"[..16]));
        var deletedUser = await c.RegisterAsync(TestData.CreateRegisterRequest($"d_{Guid.NewGuid():N}"[..16]));

        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var gid = Guid.NewGuid();
            var now = DateTimeOffset.UtcNow;
            db.ChatGroups.Add(new ChatGroup { Id = gid, CreatedByUserId = sharedUser.UserId, CreatedAt = now, LastActivityAt = now });
            db.GroupMembers.Add(new GroupMember { GroupId = gid, UserId = sharedUser.UserId, Role = GroupMemberRole.Admin, JoinedAt = now });
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(), GroupId = gid, HomeServerDomain = "dl-local.test",
                RemoteUserId = Guid.NewGuid(), RemoteServerDomain = "dl-good.test", Role = "member", JoinedAt = now,
            });
            var du = await db.Users.FirstAsync(u => u.Id == deletedUser.UserId);
            du.IsDeleted = true;
            await db.SaveChangesAsync();
        }

        HttpRequestMessage SignGet(GdotChat.Application.Federation.Ed25519FederationSigner signer, string origin, string path)
        {
            var signed = GdotChat.Application.Federation.S2SRequestSigner.Sign(signer, "GET", path, [], origin, "dl-local.test");
            var req = new HttpRequestMessage(HttpMethod.Get, path);
            req.Headers.TryAddWithoutValidation(GdotChat.Application.Federation.S2SHeaders.Origin, signed.OriginDomain);
            req.Headers.TryAddWithoutValidation(GdotChat.Application.Federation.S2SHeaders.Destination, signed.DestinationDomain);
            req.Headers.TryAddWithoutValidation(GdotChat.Application.Federation.S2SHeaders.Timestamp, signed.TimestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture));
            req.Headers.TryAddWithoutValidation(GdotChat.Application.Federation.S2SHeaders.Nonce, signed.Nonce);
            req.Headers.TryAddWithoutValidation(GdotChat.Application.Federation.S2SHeaders.Signature, signed.SignatureBase64);
            return req;
        }

        // Peer sharing active group gets 200 OK (and limit=500 is clamped <= 64)
        var okResp = await c.SendAsync(SignGet(goodPeer, "dl-good.test", $"/v1/s2s/users/by-id/{sharedUser.UserId}/device-lists?limit=500"));
        Assert.Equal(HttpStatusCode.OK, okResp.StatusCode);
        var okDto = await okResp.Content.ReadFromJsonAsync<S2SDeviceListsResponse>(JsonOpts);
        Assert.NotNull(okDto);
        Assert.InRange(okDto!.Lists.Count, 1, 64);

        // Peer NOT sharing group, unknown user, and deleted user all return identical 404 USER_NOT_FOUND
        var rNoGroup = await c.SendAsync(SignGet(otherPeer, "dl-other.test", $"/v1/s2s/users/by-id/{sharedUser.UserId}/device-lists"));
        var bNoGroup = await rNoGroup.Content.ReadAsStringAsync();
        var rUnknown = await c.SendAsync(SignGet(otherPeer, "dl-other.test", $"/v1/s2s/users/by-id/{Guid.NewGuid()}/device-lists"));
        var bUnknown = await rUnknown.Content.ReadAsStringAsync();
        var rDeleted = await c.SendAsync(SignGet(otherPeer, "dl-other.test", $"/v1/s2s/users/by-id/{deletedUser.UserId}/device-lists"));
        var bDeleted = await rDeleted.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.NotFound, rNoGroup.StatusCode);
        Assert.Equal(rUnknown.StatusCode, rNoGroup.StatusCode);
        Assert.Equal(rDeleted.StatusCode, rNoGroup.StatusCode);
        Assert.Equal(bUnknown, bNoGroup);
        Assert.Equal(bDeleted, bNoGroup);

        // 4th request from dl-other.test within 1 min hits per-origin rate limit (429)
        var rLimited = await c.SendAsync(SignGet(otherPeer, "dl-other.test", $"/v1/s2s/users/by-id/{sharedUser.UserId}/device-lists"));
        Assert.Equal(HttpStatusCode.TooManyRequests, rLimited.StatusCode);
    }

    [Fact]
    public async Task Sec73_RemoteDeviceListResolver_KtPinFailClosedNoCacheAndUnpinnedWarning()
    {
        using var acct = new KitAccount();
        var phone = acct.NewPhone();
        var v1 = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone), 1)]));
        var v1Hash = DeviceListHashing.ListHash(v1.Body);
        using var ktKey = Key.Create(SignatureAlgorithm.Ed25519);
        var ktPubB64 = Convert.ToBase64String(ktKey.PublicKey.Export(KeyBlobFormat.RawPublicKey));

        var pinnedPeer = new FederationPeerConfig
        {
            Domain = "kt-peer.test", BaseUrl = "http://127.0.0.1:9", Enabled = true, KtPublicKey = ktPubB64,
        };
        var pinnedOpts = new MutableOptionsMonitor<FederationOptions>(new FederationOptions
        {
            Enabled = true, ServerDomain = "local.test", Peers = [pinnedPeer],
        });

        // 1. Pinned + valid proof -> accepted and cached (2nd call skips HTTP)
        var leaf = KtMessages.LeafHash(acct.AccountId, 1, v1Hash, v1.List.IssuedAt);
        var sthSig = SignatureAlgorithm.Ed25519.Sign(ktKey, KtMessages.SthMessage(1, leaf, v1.List.IssuedAt));
        var validInclusion = new KtInclusionDto(
            0, 1, v1.List.IssuedAt, Convert.ToBase64String(v1Hash), [],
            new KtTreeHeadDto(1, Convert.ToBase64String(leaf), v1.List.IssuedAt, Convert.ToBase64String(sthSig)));
        var validPayload = JsonSerializer.Serialize(new S2SDeviceListsResponse(acct.AccountId, "kt-peer.test", [ToDto(v1)], false, validInclusion), JsonOpts);
        var validHttp = new FakeFedHttpClient((_, _, _) => Task.FromResult(new S2SHttpResult(true, 200, validPayload)));
        var validResolver = new RemoteDeviceListResolver(pinnedOpts, new StaticPeerRegistry(pinnedPeer), validHttp, new StubRateLimiter(true), NullLogger<RemoteDeviceListResolver>.Instance);
        Assert.True((await validResolver.ResolveAsync(acct.AccountId, "kt-peer.test")).Ok);
        Assert.True((await validResolver.ResolveAsync(acct.AccountId, "kt-peer.test")).Ok);
        Assert.Equal(1, validHttp.CallCount);

        // 2. Pinned + missing proof -> rejected and NOT cached (2nd call hits HTTP again)
        var missingPayload = JsonSerializer.Serialize(new S2SDeviceListsResponse(acct.AccountId, "kt-peer.test", [ToDto(v1)], false, null), JsonOpts);
        var missingHttp = new FakeFedHttpClient((_, _, _) => Task.FromResult(new S2SHttpResult(true, 200, missingPayload)));
        var missingResolver = new RemoteDeviceListResolver(pinnedOpts, new StaticPeerRegistry(pinnedPeer), missingHttp, new StubRateLimiter(true), NullLogger<RemoteDeviceListResolver>.Instance);
        var m1 = await missingResolver.ResolveAsync(acct.AccountId, "kt-peer.test");
        var m2 = await missingResolver.ResolveAsync(acct.AccountId, "kt-peer.test");
        Assert.False(m1.Ok);
        Assert.Equal("INVALID_REMOTE_KT_PROOF", m1.ErrorCode);
        Assert.False(m2.Ok);
        Assert.Equal(2, missingHttp.CallCount);

        // 3. Pinned + tampered proof -> rejected and NOT cached
        var badSig = sthSig.ToArray(); badSig[0] ^= 0xFF;
        var badInclusion = validInclusion with { Head = validInclusion.Head with { SignatureBase64 = Convert.ToBase64String(badSig) } };
        var badPayload = JsonSerializer.Serialize(new S2SDeviceListsResponse(acct.AccountId, "kt-peer.test", [ToDto(v1)], false, badInclusion), JsonOpts);
        var badHttp = new FakeFedHttpClient((_, _, _) => Task.FromResult(new S2SHttpResult(true, 200, badPayload)));
        var badResolver = new RemoteDeviceListResolver(pinnedOpts, new StaticPeerRegistry(pinnedPeer), badHttp, new StubRateLimiter(true), NullLogger<RemoteDeviceListResolver>.Instance);
        var b1 = await badResolver.ResolveAsync(acct.AccountId, "kt-peer.test");
        var b2 = await badResolver.ResolveAsync(acct.AccountId, "kt-peer.test");
        Assert.False(b1.Ok);
        Assert.Equal("INVALID_REMOTE_KT_PROOF", b1.ErrorCode);
        Assert.False(b2.Ok);
        Assert.Equal(2, badHttp.CallCount);

        // 4. Unpinned peer -> accepted via MIK/DSK chain AND logs warning
        var unpinnedPeer = new FederationPeerConfig { Domain = "nokt-peer.test", BaseUrl = "http://127.0.0.1:9", Enabled = true, KtPublicKey = null };
        var unpinnedOpts = new MutableOptionsMonitor<FederationOptions>(new FederationOptions { Enabled = true, ServerDomain = "local.test", Peers = [unpinnedPeer] });
        var unpinnedPayload = JsonSerializer.Serialize(new S2SDeviceListsResponse(acct.AccountId, "nokt-peer.test", [ToDto(v1)], false, null), JsonOpts);
        var capLog = new CapturingLogger<RemoteDeviceListResolver>();
        var unpinnedResolver = new RemoteDeviceListResolver(
            unpinnedOpts, new StaticPeerRegistry(unpinnedPeer),
            new FakeFedHttpClient((_, _, _) => Task.FromResult(new S2SHttpResult(true, 200, unpinnedPayload))),
            new StubRateLimiter(true), capLog);
        Assert.True((await unpinnedResolver.ResolveAsync(acct.AccountId, "nokt-peer.test")).Ok);
        Assert.Contains(capLog.Entries, e => e.Level == LogLevel.Warning && e.Message.Contains("KtPublicKey", StringComparison.Ordinal));
    }
}
