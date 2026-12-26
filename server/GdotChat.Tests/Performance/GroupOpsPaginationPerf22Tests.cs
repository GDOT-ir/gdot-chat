using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace GdotChat.Tests.Performance;

/// <summary>
/// PERF-22 Option 1 tests: pagination, clamping, backward-compatible no-param calls, headers,
/// active-first member capping, hide-hook accuracy, batched server ReplayAsync, S2S ops paging,
/// and FederationProxy local + remote forwarding against real PostgreSQL.
/// </summary>
[Collection("Integration")]
public sealed class GroupOpsPaginationPerf22Tests
{
    private const int SeededChainLength = 450;

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _factory;

    public GroupOpsPaginationPerf22Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private sealed class StubFederationHttpClient : IFederationHttpClient
    {
        public Func<string, HttpMethod, string, string?, string?, Task<S2SHttpResult>> Handler { get; set; } =
            (_, _, _, _, _) => Task.FromResult(new S2SHttpResult(false, 503, string.Empty, "unconfigured"));

        public ConcurrentQueue<(string Peer, string Method, string Path)> Calls { get; } = new();

        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            string? jsonBody = null,
            string? idempotencyKey = null,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery));
            return Handler(targetPeerDomain, method, pathAndQuery, jsonBody, idempotencyKey);
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes, CancellationToken ct = default) =>
            throw new NotSupportedException();

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    private WebApplicationFactory<Program> CreateFederatedFactory(
        string serverDomain,
        string peerDomain,
        string peerPubBase64,
        StubFederationHttpClient? stubHttp = null)
    {
        var serverSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        return _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", serverDomain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            builder.UseSetting("Federation:Peers:0:Domain", peerDomain);
            builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5999");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", peerPubBase64);
            builder.UseSetting("Federation:Peers:0:Enabled", "true");

            if (stubHttp is not null)
            {
                builder.ConfigureServices(services =>
                {
                    services.RemoveAll<IFederationHttpClient>();
                    services.AddSingleton<IFederationHttpClient>(stubHttp);
                });
            }
        });
    }

    private static HttpRequestMessage BuildSignedS2SGet(
        Ed25519FederationSigner peerSigner,
        string pathAndQuery,
        string originDomain,
        string destDomain)
    {
        var signed = S2SRequestSigner.Sign(peerSigner, HttpMethod.Get.Method, pathAndQuery, [], originDomain, destDomain);
        var req = new HttpRequestMessage(HttpMethod.Get, pathAndQuery);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(CultureInfo.InvariantCulture));
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        return req;
    }

    private static string Header(HttpResponseMessage resp, string name) =>
        resp.Headers.TryGetValues(name, out var vals) ? vals.FirstOrDefault() ?? string.Empty : string.Empty;

    private static (byte[] Body, byte[] Signature) DecodeEnvelope(string signedBase64)
    {
        var raw = Convert.FromBase64String(signedBase64);
        var len = (int)System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(raw);
        return (raw.AsSpan(4, len).ToArray(), raw.AsSpan(4 + len, 64).ToArray());
    }

    private static (List<GroupMembershipOpRecord> Ops, string NextSignedBase64) BuildContinuationChain(
        AuthResultDto admin,
        AuthResultDto member,
        Guid groupId,
        byte[] genesisBody,
        int totalCount)
    {
        var ops = new List<GroupMembershipOpRecord>(totalCount - 1);
        var now = DateTimeOffset.UtcNow;
        var prevBody = genesisBody;
        var memberActive = false;
        for (var epoch = 2; epoch <= totalCount; epoch++)
        {
            string signed;
            if (!memberActive)
            {
                var opKind = epoch == 2 ? GroupMembershipCodec.Op.Add : GroupMembershipCodec.Op.Rejoin;
                signed = SignedGroup.SignAfter(admin, groupId, prevBody, epoch - 1, opKind, member.UserId, member, null);
                memberActive = true;
            }
            else
            {
                signed = SignedGroup.SignAfter(admin, groupId, prevBody, epoch - 1, GroupMembershipCodec.Op.Remove, member.UserId, member, null);
                memberActive = false;
            }
            var (body, sig) = DecodeEnvelope(signed);
            ops.Add(new GroupMembershipOpRecord
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                Epoch = epoch,
                Body = body,
                Signature = sig,
                SignerUserId = admin.UserId,
                SignerDeviceId = admin.DeviceId,
                CreatedAt = now.AddSeconds(-totalCount + epoch),
            });
            prevBody = body;
        }

        // Prepare one more valid op (totalCount + 1) for verifying batched ReplayAsync via VerifyNextAsync.
        var nextOpKind = memberActive ? GroupMembershipCodec.Op.Remove : GroupMembershipCodec.Op.Rejoin;
        var nextSigned = SignedGroup.SignAfter(admin, groupId, prevBody, totalCount, nextOpKind, member.UserId, member, null);
        return (ops, nextSigned);
    }

    [Fact]
    public async Task MembershipEndpoint_Pages450Ops_ClampsLimits_SupportsLegacyCalls_AndBatchedReplay()
    {
        using var setup = _factory.CreateClient();
        var admin = await setup.RegisterAsync();
        var member = await setup.RegisterAsync();
        using var adminClient = TestFlows.ClientFor(_factory, admin);

        // Epoch 1 is the real signed genesis with [admin] only.
        var group = await SignedGroup.CreateAsync(adminClient, admin, []);
        string nextSigned;
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var genesis = db.GroupMembershipOps.Single(o => o.GroupId == group.Id && o.Epoch == 1);
            var (ops, next) = BuildContinuationChain(admin, member, group.Id, genesis.Body, SeededChainLength);
            nextSigned = next;
            db.GroupMembershipOps.AddRange(ops);
            await db.SaveChangesAsync();
        }

        // 1. Legacy no-param call returns first 200 ops as JSON array + pagination headers.
        var legacyResp = await adminClient.GetAsync($"/v1/groups/{group.Id}/membership");
        legacyResp.EnsureSuccessStatusCode();
        var legacyOps = await legacyResp.Content.ReadFromJsonAsync<List<GroupMembershipOpDto>>(JsonOpts);
        Assert.NotNull(legacyOps);
        Assert.Equal(200, legacyOps!.Count);
        Assert.Equal(1, legacyOps[0].Epoch);
        Assert.Equal(200, legacyOps[^1].Epoch);
        Assert.Equal("true", Header(legacyResp, "X-Has-More"));
        Assert.Equal("200", Header(legacyResp, "X-Next-After-Epoch"));

        // 2. limit=999 clamps to 200.
        var bigResp = await adminClient.GetAsync($"/v1/groups/{group.Id}/membership?afterEpoch=0&limit=999");
        bigResp.EnsureSuccessStatusCode();
        var bigOps = await bigResp.Content.ReadFromJsonAsync<List<GroupMembershipOpDto>>(JsonOpts);
        Assert.Equal(200, bigOps!.Count);
        Assert.Equal("true", Header(bigResp, "X-Has-More"));
        Assert.Equal("200", Header(bigResp, "X-Next-After-Epoch"));

        // 3. limit=0 clamps to 1 and negative afterEpoch clamps to 0.
        var tinyResp = await adminClient.GetAsync($"/v1/groups/{group.Id}/membership?afterEpoch=-5&limit=0");
        tinyResp.EnsureSuccessStatusCode();
        var tinyOps = await tinyResp.Content.ReadFromJsonAsync<List<GroupMembershipOpDto>>(JsonOpts);
        Assert.Single(tinyOps!);
        Assert.Equal(1, tinyOps![0].Epoch);
        Assert.Equal("true", Header(tinyResp, "X-Has-More"));
        Assert.Equal("1", Header(tinyResp, "X-Next-After-Epoch"));

        // 4. Full cursor loop collects all 450 ops ordered by epoch with zero duplicates or gaps.
        var collected = new List<GroupMembershipOpDto>();
        var cursor = 0;
        var pages = 0;
        while (true)
        {
            var resp = await adminClient.GetAsync($"/v1/groups/{group.Id}/membership?afterEpoch={cursor}&limit=200");
            resp.EnsureSuccessStatusCode();
            var page = await resp.Content.ReadFromJsonAsync<List<GroupMembershipOpDto>>(JsonOpts);
            collected.AddRange(page!);
            pages++;
            if (Header(resp, "X-Has-More") != "true")
                break;
            cursor = int.Parse(Header(resp, "X-Next-After-Epoch"), CultureInfo.InvariantCulture);
        }
        Assert.Equal(3, pages);
        Assert.Equal(SeededChainLength, collected.Count);
        Assert.Equal(Enumerable.Range(1, SeededChainLength), collected.Select(o => o.Epoch));

        // 5. Hide hook + paging computes accurate X-Has-More.
        var hideHook = _factory.Services.GetRequiredService<GroupMembershipHideHook>();
        try
        {
            hideHook.Hide(group.Id, admin.UserId, 200);
            var hiddenResp = await adminClient.GetAsync($"/v1/groups/{group.Id}/membership?afterEpoch=0&limit=200");
            hiddenResp.EnsureSuccessStatusCode();
            var hiddenOps = await hiddenResp.Content.ReadFromJsonAsync<List<GroupMembershipOpDto>>(JsonOpts);
            Assert.Equal(200, hiddenOps!.Count);
            Assert.Equal("false", Header(hiddenResp, "X-Has-More"));
            Assert.Equal(string.Empty, Header(hiddenResp, "X-Next-After-Epoch"));
        }
        finally
        {
            hideHook.Reset(group.Id, admin.UserId);
        }

        // 6. Server-side batched ReplayAsync verifies epoch 451 across multiple 200-op batches.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var authority = new GroupMembershipAuthority(db, IdentityClock.System);
            var verified = await authority.VerifyNextAsync(group.Id, nextSigned, CancellationToken.None);
            Assert.Equal(SeededChainLength + 1, verified.Op.Epoch);
        }
    }

    [Fact]
    public async Task ListMembersEndpoint_CapsAtMaxMembers_KeepingActiveMembersFirst()
    {
        var suffix = Guid.NewGuid().ToString("N")[..8];
        using var setup = _factory.CreateClient();
        var admin = await setup.RegisterAsync(TestData.CreateRegisterRequest($"pm22a_{suffix}"));
        using var adminClient = TestFlows.ClientFor(_factory, admin);
        var group = await SignedGroup.CreateAsync(adminClient, admin, []);

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            // Seed 260 extra rows: 20 departed (oldest JoinedAt) and 240 active. Total rows = 261 > 256.
            var extraUsers = new List<User>(260);
            var extraMembers = new List<GroupMember>(260);
            for (var i = 0; i < 260; i++)
            {
                var uid = Guid.NewGuid();
                extraUsers.Add(new User
                {
                    Id = uid,
                    Username = $"pm22_{suffix}_{i:D3}",
                    MasterIdentityKey = RandomNumberGenerator.GetBytes(32),
                    CreatedAt = now,
                });
                extraMembers.Add(new GroupMember
                {
                    GroupId = group.Id,
                    UserId = uid,
                    Role = GroupMemberRole.Member,
                    JoinedAt = now.AddMinutes(-500 + i),
                    LeftAt = i < 20 ? now.AddMinutes(-100 + i) : null,
                });
            }
            db.Users.AddRange(extraUsers);
            db.GroupMembers.AddRange(extraMembers);
            await db.SaveChangesAsync();
        }

        var members = await adminClient.GetFromJsonAsync<List<GroupMemberDto>>($"/v1/groups/{group.Id}/members", JsonOpts);
        Assert.NotNull(members);
        Assert.Equal(GroupService.DefaultMaxMembers, members!.Count);
        // All 241 active members (admin + 240 active) must appear before departed ones.
        Assert.Equal(241, members.Count(m => m.LeftAt is null));
        Assert.Contains(members, m => m.UserId == admin.UserId);
    }

    [Fact]
    public async Task S2SAndFederationProxy_Page450Ops_ClampLimits_AndCapRoutes()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var peerPub = Convert.ToBase64String(peerSigner.PublicKey);
        const string homeDomain = "p22-home.test";
        const string peerDomain = "p22-peer.test";

        var stub = new StubFederationHttpClient();
        await using var factory = CreateFederatedFactory(homeDomain, peerDomain, peerPub, stub);
        using var anon = factory.CreateClient();
        var admin = await anon.RegisterAsync(TestData.CreateRegisterRequest($"p22adm_{Guid.NewGuid():N}"[..16]));
        using var adminClient = TestFlows.ClientFor(factory, admin);
        var group = await SignedGroup.CreateAsync(adminClient, admin, []);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;

            // Keep the signed genesis row (epoch 1; group_membership_ops is append-only per SEC-67)
            // and append synthetic epochs 2..450.
            var dummyBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
                group.Id, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
                admin.UserId, admin.DeviceId, 1,
                [new GroupMembershipCodec.MemberPin(admin.UserId, GroupMembershipCodec.Role.Admin, RandomNumberGenerator.GetBytes(32), homeDomain)],
                null, null, null));
            for (var epoch = 2; epoch <= SeededChainLength; epoch++)
            {
                db.GroupMembershipOps.Add(new GroupMembershipOpRecord
                {
                    Id = Guid.NewGuid(),
                    GroupId = group.Id,
                    Epoch = epoch,
                    Body = dummyBody,
                    Signature = GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("perf22-op", dummyBody),
                    SignerUserId = admin.UserId,
                    SignerDeviceId = admin.DeviceId,
                    CreatedAt = now.AddSeconds(-SeededChainLength + epoch),
                });
            }

            // Seed 265 routes with active peer route last (verifies AnyAsync participation check isn't cut off by Take).
            for (var i = 0; i < 264; i++)
            {
                db.FederatedGroupRoutes.Add(new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = group.Id,
                    HomeServerDomain = homeDomain,
                    RemoteUserId = Guid.NewGuid(),
                    RemoteServerDomain = $"old-{i}.test",
                    Role = "member",
                    JoinedAt = now.AddMinutes(-300 + i),
                    LeftAt = now.AddMinutes(-10),
                });
            }
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = group.Id,
                HomeServerDomain = homeDomain,
                RemoteUserId = Guid.NewGuid(),
                RemoteServerDomain = peerDomain,
                Role = "member",
                JoinedAt = now,
                LeftAt = null,
            });
            await db.SaveChangesAsync();
        }

        // 1. S2S endpoint pages 450 ops, clamps limit=999->200, caps routes at DefaultMaxMembers.
        var s2sCollected = new List<FederatedGroupOpDto>();
        var s2sCursor = 0;
        var s2sPages = 0;
        while (true)
        {
            using var req = BuildSignedS2SGet(peerSigner, $"/v1/s2s/groups/{group.Id}/ops?afterEpoch={s2sCursor}&limit=999", peerDomain, homeDomain);
            var resp = await anon.SendAsync(req);
            Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
            var dto = await resp.Content.ReadFromJsonAsync<S2SGroupOpsResponse>(JsonOpts);
            Assert.NotNull(dto);
            Assert.Equal(GroupService.DefaultMaxMembers, dto!.Members.Count);
            Assert.Contains(dto.Members, m => m.ServerDomain == peerDomain && m.Active);
            Assert.True(dto.Ops.Count <= 200);
            Assert.Equal(dto.HasMore ? "true" : "false", Header(resp, "X-Has-More"));
            s2sCollected.AddRange(dto.Ops);
            s2sPages++;
            if (!dto.HasMore) break;
            s2sCursor = dto.NextAfterEpoch!.Value;
        }
        Assert.Equal(3, s2sPages);
        Assert.Equal(SeededChainLength, s2sCollected.Count);
        Assert.Equal(Enumerable.Range(1, SeededChainLength), s2sCollected.Select(o => o.Epoch));

        // 2. Local FederationProxy endpoint pages and clamps identically (uses stored home domain).
        var proxyResp = await adminClient.GetAsync($"/v1/federation/groups/{group.Id}/ops?limit=0");
        Assert.Equal(HttpStatusCode.OK, proxyResp.StatusCode);
        var proxyDto = await proxyResp.Content.ReadFromJsonAsync<S2SGroupOpsResponse>(JsonOpts);
        Assert.Single(proxyDto!.Ops);
        Assert.True(proxyDto.HasMore);
        Assert.Equal(1, proxyDto.NextAfterEpoch);
        Assert.Equal("true", Header(proxyResp, "X-Has-More"));
        Assert.Equal("1", Header(proxyResp, "X-Next-After-Epoch"));
        Assert.Equal(GroupService.DefaultMaxMembers, proxyDto.Members.Count);

        // 3. Remote FederationProxy branch clamps limit, forwards it to stored HomeServerDomain, and mirrors headers.
        var remoteGroupId = Guid.NewGuid();
        using (var rScope = factory.Services.CreateScope())
        {
            var rdb = rScope.ServiceProvider.GetRequiredService<AppDbContext>();
            var rNow = DateTimeOffset.UtcNow;
            rdb.ChatGroups.Add(new ChatGroup { Id = remoteGroupId, CreatedByUserId = admin.UserId, CreatedAt = rNow, LastActivityAt = rNow });
            rdb.GroupMembers.Add(new GroupMember { Id = Guid.NewGuid(), GroupId = remoteGroupId, UserId = admin.UserId, Role = GroupMemberRole.Admin, JoinedAt = rNow });
            rdb.FederatedGroupRoutes.Add(new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = remoteGroupId, HomeServerDomain = peerDomain, RemoteUserId = admin.UserId, RemoteServerDomain = homeDomain, Role = "admin", JoinedAt = rNow });
            await rdb.SaveChangesAsync();
        }
        stub.Handler = (_, method, path, _, _) =>
        {
            Assert.Equal(HttpMethod.Get, method);
            Assert.Equal($"/v1/s2s/groups/{remoteGroupId}/ops?afterEpoch=0&limit=200", path);
            var body = JsonSerializer.Serialize(new S2SGroupOpsResponse(
                remoteGroupId, peerDomain, [], [], HasMore: true, NextAfterEpoch: 200), JsonOpts);
            return Task.FromResult(new S2SHttpResult(true, 200, body));
        };
        var remoteResp = await adminClient.GetAsync($"/v1/federation/groups/{remoteGroupId}/ops?afterEpoch=-3&limit=500");
        Assert.Equal(HttpStatusCode.OK, remoteResp.StatusCode);
        var remoteDto = await remoteResp.Content.ReadFromJsonAsync<S2SGroupOpsResponse>(JsonOpts);
        Assert.True(remoteDto!.HasMore);
        Assert.Equal(200, remoteDto.NextAfterEpoch);
        Assert.Equal("true", Header(remoteResp, "X-Has-More"));
        Assert.Equal("200", Header(remoteResp, "X-Next-After-Epoch"));
    }
}
