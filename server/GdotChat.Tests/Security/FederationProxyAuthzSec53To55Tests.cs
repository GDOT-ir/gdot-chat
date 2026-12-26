using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace GdotChat.Tests.Security;

/// <summary>
/// Focused real-PostgreSQL authorization regression tests for SEC-53, SEC-54, and SEC-55
/// on FederationProxyController (/v1/federation/groups*).
/// </summary>
[Collection("Integration")]
public sealed class FederationProxyAuthzSec53To55Tests
{
    private const string OwnDomain = "sec53-home.example";
    private const string PeerDomain = "sec53-peer.example";
    private const string OtherHomeDomain = "sec53-other-home.example";
    private const long H48 = 48L * 60 * 60 * 1000;

    private readonly GdotChatWebApplicationFactory _factory;

    public FederationProxyAuthzSec53To55Tests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    private sealed class RecordingFederationHttpClient : IFederationHttpClient
    {
        public ConcurrentQueue<(string Peer, HttpMethod Method, string Path)> Calls { get; } = new();

        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            string? jsonBody = null,
            string? idempotencyKey = null,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method, pathAndQuery));
            if (method == HttpMethod.Get && pathAndQuery.Contains("/ops", StringComparison.Ordinal))
            {
                var body = JsonSerializer.Serialize(
                    new S2SGroupOpsResponse(
                        Guid.TryParseExact(pathAndQuery.AsSpan("/v1/s2s/groups/".Length, 36), "D", out var pg) ? pg : Guid.Empty,
                        targetPeerDomain,
                        Array.Empty<FederatedGroupMemberRouteDto>(),
                        Array.Empty<FederatedGroupOpDto>()),
                    new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
                return Task.FromResult(new S2SHttpResult(true, 200, body));
            }
            return Task.FromResult(new S2SHttpResult(true, 200, """{"ok":true}"""));
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(new S2SBinaryResult(false, 403, Array.Empty<byte>(), ErrorMessage: "INVALID_DOWNLOAD_TOKEN"));

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(S2SStreamResult.Failure(403, "INVALID_DOWNLOAD_TOKEN"));
    }

    private (WebApplicationFactory<Program> Host, RecordingFederationHttpClient Stub) CreateHost()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var otherSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var stub = new RecordingFederationHttpClient();
        var serverSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

        var host = _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", OwnDomain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            builder.UseSetting("Federation:Peers:0:Domain", PeerDomain);
            builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5998");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(peerSigner.PublicKey));
            builder.UseSetting("Federation:Peers:0:Enabled", "true");
            builder.UseSetting("Federation:Peers:1:Domain", OtherHomeDomain);
            builder.UseSetting("Federation:Peers:1:BaseUrl", "http://127.0.0.1:5997");
            builder.UseSetting("Federation:Peers:1:PublicKeyBase64", Convert.ToBase64String(otherSigner.PublicKey));
            builder.UseSetting("Federation:Peers:1:Enabled", "true");
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IFederationHttpClient>();
                services.AddSingleton<IFederationHttpClient>(stub);
            });
        });

        return (host, stub);
    }

    private static async Task<AuthResultDto> RegisterAsync(WebApplicationFactory<Program> host)
    {
        using var anon = host.CreateClient();
        return await anon.RegisterAsync();
    }

    private static async Task<AuthResultDto> AddPendingDeviceAsync(WebApplicationFactory<Program> host, AuthResultDto primary)
    {
        var (acct, dev1) = HttpClientExtensions.KitFor(primary.DeviceId);
        var pending = acct.NewPhone();
        var v = acct.Current!.List.Version + 1;
        var t = acct.NextIssuedAt();
        var next = acct.SignDsk(
            acct.Body(v, [.. acct.Carried(), acct.Entry(pending, acct.Endorse(dev1, pending), v, pending: true, activatesAt: t + H48)], issuedAt: t),
            dev1);
        var res = await IdentityApi.SubmitAndAcceptAsync(host, acct, next, pending.Bundle(otks: 3));
        res.EnsureSuccessStatusCode();
        HttpClientExtensions.Remember(acct, pending);
        return await ChallengeKit.LoginAsync(host, pending);
    }

    private static async Task<(Guid GroupId, byte[] OrigMeta, Guid RemoteMemberId)> SeedFederatedGroupAsync(
        WebApplicationFactory<Program> host,
        Guid adminUserId,
        Guid memberUserId,
        string homeDomain = OwnDomain,
        string metaText = "ORIG_FED_META")
    {
        var groupId = Guid.NewGuid();
        var remoteMemberId = Guid.NewGuid();
        var metaBytes = Encoding.UTF8.GetBytes(metaText);
        var now = DateTimeOffset.UtcNow;

        using var scope = host.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        db.ChatGroups.Add(new ChatGroup
        {
            Id = groupId,
            EncryptedMetadata = metaBytes,
            CreatedByUserId = adminUserId,
            CreatedAt = now,
            LastActivityAt = now,
        });
        db.GroupMembers.AddRange(
            new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = adminUserId,
                Role = GroupMemberRole.Admin,
                JoinedAt = now,
            },
            new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = memberUserId,
                Role = GroupMemberRole.Member,
                JoinedAt = now,
            });
        db.FederatedGroupRoutes.AddRange(
            new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = homeDomain,
                RemoteUserId = adminUserId,
                RemoteServerDomain = OwnDomain,
                Role = "admin",
                JoinedAt = now,
            },
            new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = homeDomain,
                RemoteUserId = memberUserId,
                RemoteServerDomain = OwnDomain,
                Role = "member",
                JoinedAt = now,
            },
            new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = homeDomain,
                RemoteUserId = remoteMemberId,
                RemoteServerDomain = PeerDomain,
                Role = "member",
                JoinedAt = now,
            });
        db.GroupMembershipOps.Add(new GroupMembershipOpRecord
        {
            Id = Guid.NewGuid(),
            GroupId = groupId,
            Epoch = 1,
            Body = Encoding.UTF8.GetBytes("SECRET_OP_BODY"),
            Signature = GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("sec53-op", Encoding.UTF8.GetBytes("SECRET_OP_BODY")),
            SignerUserId = adminUserId,
            SignerDeviceId = Guid.NewGuid(),
            CreatedAt = now,
        });
        await db.SaveChangesAsync();

        return (groupId, metaBytes, remoteMemberId);
    }

    [Fact]
    public async Task NonMember_AndMissingGroup_AreBlockedOnAllThree_WithZeroDbWritesOrS2SCalls()
    {
        var (host, stub) = CreateHost();
        using var _ = host;

        var admin = await RegisterAsync(host);
        var member = await RegisterAsync(host);
        var outsider = await RegisterAsync(host);
        var (groupId, origMeta, remoteMemberId) = await SeedFederatedGroupAsync(host, admin.UserId, member.UserId);

        using var outsiderClient = TestFlows.ClientFor(host, outsider);

        // SEC-53 local branch
        var opsLocal = await outsiderClient.GetAsync($"/v1/federation/groups/{groupId}/ops");
        var opsLocalBody = await opsLocal.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Forbidden, opsLocal.StatusCode);
        Assert.Contains("NOT_A_MEMBER", opsLocalBody, StringComparison.Ordinal);
        Assert.DoesNotContain(remoteMemberId.ToString(), opsLocalBody, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("SECRET_OP_BODY", opsLocalBody, StringComparison.Ordinal);

        // SEC-53 remote branch (must not dial home server)
        var opsRemote = await outsiderClient.GetAsync($"/v1/federation/groups/{groupId}/ops?afterEpoch=0");
        Assert.Equal(HttpStatusCode.Forbidden, opsRemote.StatusCode);
        Assert.Contains("NOT_A_MEMBER", await opsRemote.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // SEC-54 sync
        var syncRes = await outsiderClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            groupId,
            null,
            [
                new FederatedGroupMemberRouteDto(outsider.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(remoteMemberId, PeerDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.Forbidden, syncRes.StatusCode);
        Assert.Contains("NOT_A_MEMBER", await syncRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // SEC-55 send
        var sendRes = await outsiderClient.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages", new FederatedGroupSendRequest(
            [new FederatedGroupMessageEnvelopeDto(PeerDomain, remoteMemberId, Guid.NewGuid(), 4, Convert.ToBase64String([1, 2, 3, 4]))]));
        Assert.Equal(HttpStatusCode.Forbidden, sendRes.StatusCode);
        Assert.Contains("NOT_A_MEMBER", await sendRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // Missing group returns the same 403 NOT_A_MEMBER (no existence oracle)
        var missingGroupId = Guid.NewGuid();
        var missingOps = await outsiderClient.GetAsync($"/v1/federation/groups/{missingGroupId}/ops");
        var missingSend = await outsiderClient.PostAsJsonAsync($"/v1/federation/groups/{missingGroupId}/messages", new FederatedGroupSendRequest(
            [new FederatedGroupMessageEnvelopeDto(PeerDomain, remoteMemberId, Guid.NewGuid(), 4, Convert.ToBase64String([1, 2, 3, 4]))]));
        Assert.Equal(HttpStatusCode.Forbidden, missingOps.StatusCode);
        Assert.Contains("NOT_A_MEMBER", await missingOps.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.Forbidden, missingSend.StatusCode);
        Assert.Contains("NOT_A_MEMBER", await missingSend.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        Assert.Empty(stub.Calls);

        // Verify zero database mutations
        using var verifyScope = host.Services.CreateScope();
        var db = verifyScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var grp = db.ChatGroups.AsNoTracking().Single(g => g.Id == groupId);
        Assert.Equal(origMeta, grp.EncryptedMetadata);
        Assert.Equal(2, db.GroupMembers.AsNoTracking().Count(m => m.GroupId == groupId));
        Assert.False(db.GroupMembers.AsNoTracking().Any(m => m.GroupId == groupId && m.UserId == outsider.UserId));
        Assert.Equal(3, db.FederatedGroupRoutes.AsNoTracking().Count(r => r.GroupId == groupId));
        Assert.False(db.FederatedGroupRoutes.AsNoTracking().Any(r => r.GroupId == groupId && r.RemoteUserId == outsider.UserId));
        Assert.Equal(0, db.FederatedOutbox.AsNoTracking().Count(o => o.EndpointPath.Contains(groupId.ToString())));
    }

    [Fact]
    public async Task MemberWithoutAdminRole_CannotSyncGroup_AndCannotSelfPromote()
    {
        var (host, stub) = CreateHost();
        using var _ = host;

        var admin = await RegisterAsync(host);
        var member = await RegisterAsync(host);
        var (groupId, origMeta, remoteMemberId) = await SeedFederatedGroupAsync(host, admin.UserId, member.UserId);

        using var memberClient = TestFlows.ClientFor(host, member);

        // Non-admin member cannot call SyncGroupAsync (SEC-54)
        var syncRes = await memberClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            groupId,
            null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "member", true),
                new FederatedGroupMemberRouteDto(member.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(remoteMemberId, PeerDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.Forbidden, syncRes.StatusCode);
        Assert.Contains("ONLY_ADMINS_CAN_SYNC_GROUP", await syncRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Empty(stub.Calls);

        using var verifyScope = host.Services.CreateScope();
        var db = verifyScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var grp = db.ChatGroups.AsNoTracking().Single(g => g.Id == groupId);
        Assert.Equal(origMeta, grp.EncryptedMetadata);
        Assert.Equal(GroupMemberRole.Admin, db.GroupMembers.AsNoTracking().Single(m => m.GroupId == groupId && m.UserId == admin.UserId).Role);
        Assert.Equal(GroupMemberRole.Member, db.GroupMembers.AsNoTracking().Single(m => m.GroupId == groupId && m.UserId == member.UserId).Role);

        // Legitimate non-admin member CAN read ops (local group + remote-homed group) and send group messages
        var opsLocal = await memberClient.GetAsync($"/v1/federation/groups/{groupId}/ops");
        Assert.Equal(HttpStatusCode.OK, opsLocal.StatusCode);

        var remoteGroupId = Guid.NewGuid();
        using (var rScope = host.Services.CreateScope())
        {
            var rdb = rScope.ServiceProvider.GetRequiredService<AppDbContext>();
            var rNow = DateTimeOffset.UtcNow;
            rdb.ChatGroups.Add(new ChatGroup { Id = remoteGroupId, CreatedByUserId = admin.UserId, CreatedAt = rNow, LastActivityAt = rNow });
            rdb.GroupMembers.Add(new GroupMember { Id = Guid.NewGuid(), GroupId = remoteGroupId, UserId = member.UserId, Role = GroupMemberRole.Member, JoinedAt = rNow });
            rdb.FederatedGroupRoutes.Add(new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = remoteGroupId, HomeServerDomain = OtherHomeDomain, RemoteUserId = member.UserId, RemoteServerDomain = OwnDomain, Role = "member", JoinedAt = rNow });
            await rdb.SaveChangesAsync();
        }
        var opsRemote = await memberClient.GetAsync($"/v1/federation/groups/{remoteGroupId}/ops");
        Assert.Equal(HttpStatusCode.OK, opsRemote.StatusCode);

        var sendRes = await memberClient.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages", new FederatedGroupSendRequest(
            [new FederatedGroupMessageEnvelopeDto(PeerDomain, remoteMemberId, Guid.NewGuid(), 4, Convert.ToBase64String([5, 6, 7, 8]))]));
        Assert.Equal(HttpStatusCode.OK, sendRes.StatusCode);
        Assert.Equal(2, stub.Calls.Count); // 1 remote ops + 1 group send
    }

    [Fact]
    public async Task Admin_CannotMutateLocalMembersWithoutSignedOp_AndCannotReanchorRemoteGroup()
    {
        var (host, stub) = CreateHost();
        using var _ = host;

        var admin = await RegisterAsync(host);
        var member = await RegisterAsync(host);
        var extraLocal = await RegisterAsync(host);
        var (groupId, origMeta, remoteMemberId) = await SeedFederatedGroupAsync(host, admin.UserId, member.UserId);
        var (remoteGroupId, remoteOrigMeta, remoteGroupMember) = await SeedFederatedGroupAsync(
            host, admin.UserId, member.UserId, homeDomain: OtherHomeDomain, metaText: "REMOTE_ANCHORED");

        using var adminClient = TestFlows.ClientFor(host, admin);

        // 1. Admin tries to promote local member without signed op -> 403 MEMBERSHIP_OP_REQUIRED
        var promoteRes = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            groupId,
            null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(member.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(remoteMemberId, PeerDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.Forbidden, promoteRes.StatusCode);
        Assert.Contains("MEMBERSHIP_OP_REQUIRED", await promoteRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 2. Admin tries to add a new local user without signed op -> 403 MEMBERSHIP_OP_REQUIRED
        var addLocalRes = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            groupId,
            null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(member.UserId, OwnDomain, "member", true),
                new FederatedGroupMemberRouteDto(extraLocal.UserId, OwnDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.Forbidden, addLocalRes.StatusCode);
        Assert.Contains("MEMBERSHIP_OP_REQUIRED", await addLocalRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 3. Even an admin of a remote-anchored shadow group cannot re-anchor it to OwnDomain
        var reanchorRes = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            remoteGroupId,
            null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(remoteGroupMember, PeerDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.Forbidden, reanchorRes.StatusCode);
        Assert.Contains("ONLY_HOME_SERVER_MAY_SYNC_GROUP", await reanchorRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 4. Orphan routes on OwnDomain without ChatGroup row cannot be hijacked
        var orphanGroupId = Guid.NewGuid();
        using (var scope = host.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = orphanGroupId,
                HomeServerDomain = OwnDomain,
                RemoteUserId = extraLocal.UserId,
                RemoteServerDomain = OwnDomain,
                Role = "admin",
                JoinedAt = DateTimeOffset.UtcNow,
            });
            await db.SaveChangesAsync();
        }
        var orphanRes = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            orphanGroupId,
            null,
            [new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "admin", true)],
            []));
        Assert.Equal(HttpStatusCode.Forbidden, orphanRes.StatusCode);
        Assert.Contains("NOT_A_MEMBER", await orphanRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 5. Duplicate member route entry rejected
        var dupRes = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            groupId,
            null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.BadRequest, dupRes.StatusCode);
        Assert.Contains("DUPLICATE_MEMBER_ROUTE", await dupRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        Assert.Empty(stub.Calls);

        // Verify nothing was modified in DB
        using var verifyScope = host.Services.CreateScope();
        var vdb = verifyScope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(origMeta, vdb.ChatGroups.AsNoTracking().Single(g => g.Id == groupId).EncryptedMetadata);
        Assert.Equal(GroupMemberRole.Member, vdb.GroupMembers.AsNoTracking().Single(m => m.GroupId == groupId && m.UserId == member.UserId).Role);
        Assert.False(vdb.GroupMembers.AsNoTracking().Any(m => m.GroupId == groupId && m.UserId == extraLocal.UserId));
        Assert.Equal(remoteOrigMeta, vdb.ChatGroups.AsNoTracking().Single(g => g.Id == remoteGroupId).EncryptedMetadata);
        Assert.All(vdb.FederatedGroupRoutes.AsNoTracking().Where(r => r.GroupId == remoteGroupId),
            r => Assert.Equal(OtherHomeDomain, r.HomeServerDomain));
    }

    [Fact]
    public async Task CreateNewGroup_AndLegitAdminOperations_Succeed_WhileCallerMustBeAdminOnCreate()
    {
        var (host, stub) = CreateHost();
        using var _ = host;

        var admin = await RegisterAsync(host);
        var other = await RegisterAsync(host);
        var remoteUserId = Guid.NewGuid();
        var newGroupId = Guid.NewGuid();

        using var adminClient = TestFlows.ClientFor(host, admin);

        // Creating a new group without listing caller as active admin -> 403 CALLER_MUST_BE_ACTIVE_ADMIN
        var badCreate = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            newGroupId,
            null,
            [
                new FederatedGroupMemberRouteDto(other.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(remoteUserId, PeerDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.Forbidden, badCreate.StatusCode);
        Assert.Contains("CALLER_MUST_BE_ACTIVE_ADMIN", await badCreate.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // Creating a new group with caller as active admin on OwnDomain succeeds
        var goodCreate = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            newGroupId,
            null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(remoteUserId, PeerDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.OK, goodCreate.StatusCode);

        // Legitimate admin updates metadata while keeping authoritative local members unchanged
        var updateMeta = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            newGroupId,
            null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "admin", true),
                new FederatedGroupMemberRouteDto(remoteUserId, PeerDomain, "member", true),
            ],
            []));
        Assert.Equal(HttpStatusCode.OK, updateMeta.StatusCode);

        // Legitimate admin reads ops and sends message
        var opsRes = await adminClient.GetAsync($"/v1/federation/groups/{newGroupId}/ops");
        Assert.Equal(HttpStatusCode.OK, opsRes.StatusCode);

        var sendRes = await adminClient.PostAsJsonAsync($"/v1/federation/groups/{newGroupId}/messages", new FederatedGroupSendRequest(
            [new FederatedGroupMessageEnvelopeDto(PeerDomain, remoteUserId, Guid.NewGuid(), 4, Convert.ToBase64String([9, 8, 7]))]));
        Assert.Equal(HttpStatusCode.OK, sendRes.StatusCode);
        Assert.Equal(3, stub.Calls.Count); // create sync + update sync + message send

        using var verifyScope = host.Services.CreateScope();
        var db = verifyScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var grp = db.ChatGroups.AsNoTracking().Single(g => g.Id == newGroupId);
        Assert.Null(grp.EncryptedMetadata);
        Assert.Equal(admin.UserId, grp.CreatedByUserId);
        Assert.Equal(1, db.FederatedOutbox.AsNoTracking().Count(o => o.EndpointPath.Contains(newGroupId.ToString())));
    }

    [Fact]
    public async Task PendingDevice_AndAnonymous_StillReturn403And401_OnAllThreeEndpoints()
    {
        var (host, stub) = CreateHost();
        using var _ = host;

        var admin = await RegisterAsync(host);
        var pending = await AddPendingDeviceAsync(host, admin);
        var groupId = Guid.NewGuid();
        var remoteMemberId = Guid.NewGuid();

        using var anon = host.CreateClient();
        using var pendingClient = TestFlows.ClientFor(host, pending);

        var syncPayload = new FederatedGroupSyncRequest(
            groupId, null, [new FederatedGroupMemberRouteDto(admin.UserId, OwnDomain, "admin", true)], []);
        var sendPayload = new FederatedGroupSendRequest(
            [new FederatedGroupMessageEnvelopeDto(PeerDomain, remoteMemberId, Guid.NewGuid(), 4, Convert.ToBase64String([1, 2]))]);

        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync("/v1/federation/groups", syncPayload)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.GetAsync($"/v1/federation/groups/{groupId}/ops")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages", sendPayload)).StatusCode);

        var pSync = await pendingClient.PostAsJsonAsync("/v1/federation/groups", syncPayload);
        var pOps = await pendingClient.GetAsync($"/v1/federation/groups/{groupId}/ops");
        var pSend = await pendingClient.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages", sendPayload);

        Assert.Equal(HttpStatusCode.Forbidden, pSync.StatusCode);
        Assert.Contains("DEVICE_PENDING", await pSync.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.Forbidden, pOps.StatusCode);
        Assert.Contains("DEVICE_PENDING", await pOps.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.Forbidden, pSend.StatusCode);
        Assert.Contains("DEVICE_PENDING", await pSend.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Empty(stub.Calls);
    }
}
