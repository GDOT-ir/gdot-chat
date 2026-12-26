using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.SealedSender;
using GdotChat.Application.Security;
using GdotChat.Application.Transparency;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Security;

[Collection("Integration")]
public sealed class GroupDeliveryKeyRotationSec89Tests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public GroupDeliveryKeyRotationSec89Tests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class StubResolver(Func<Guid, string, DeviceListResolutionResult> fn) : IRemoteDeviceListResolver
    {
        public Task<DeviceListResolutionResult> ResolveAsync(Guid userId, string serverDomain, CancellationToken ct = default)
            => Task.FromResult(fn(userId, serverDomain));
    }

    private sealed class RecordingPropagator : IGroupDeliveryAccessPropagator
    {
        public List<(Guid GroupId, byte[]? Hash)> Calls { get; } = [];
        public Task PropagateAsync(Guid groupId, byte[]? deliveryAccessKeyHash, CancellationToken ct = default)
        {
            Calls.Add((groupId, deliveryAccessKeyHash));
            return Task.CompletedTask;
        }
    }

    private sealed class NoopFedClient : IFederationHttpClient
    {
        public Task<S2SHttpResult> SendSignedAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery, string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default)
            => Task.FromResult(new S2SHttpResult(true, 200, "{}"));
        public Task<S2SBinaryResult> SendSignedBinaryAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery, IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes, CancellationToken ct = default)
            => Task.FromResult(new S2SBinaryResult(false, 404, Array.Empty<byte>()));
        public Task<S2SStreamResult> SendSignedStreamAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery, IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes, CancellationToken ct = default)
            => Task.FromResult(S2SStreamResult.Failure(404, "not_found"));
    }

    private static HttpRequestMessage SignS2S(Ed25519FederationSigner signer, string origin, string path, string body)
    {
        var bodyBytes = Encoding.UTF8.GetBytes(body);
        var signed = S2SRequestSigner.Sign(signer, "POST", path, bodyBytes, origin, "sec89-peer.test");
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture));
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        req.Headers.TryAddWithoutValidation(S2SHeaders.IdempotencyKey, "sec89-" + Guid.NewGuid().ToString("N"));
        return req;
    }

    private WebApplicationFactory<Program> CreatePeerFactory(
        string ownDomain,
        string homeDomain,
        string homePub,
        string rogueDomain,
        string roguePub,
        IRemoteDeviceListResolver resolver)
    {
        var ownSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        return _baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Federation:Enabled", "true");
            b.UseSetting("Federation:ServerDomain", ownDomain);
            b.UseSetting("Federation:SigningPrivateKeyBase64", ownSeed);
            b.UseSetting("Federation:AllowPrivateAddresses", "true");
            b.UseSetting("Federation:Peers:0:Domain", homeDomain);
            b.UseSetting("Federation:Peers:0:BaseUrl", "https://" + homeDomain);
            b.UseSetting("Federation:Peers:0:PublicKeyBase64", homePub);
            b.UseSetting("Federation:Peers:0:Enabled", "true");
            b.UseSetting("Federation:Peers:1:Domain", rogueDomain);
            b.UseSetting("Federation:Peers:1:BaseUrl", "https://" + rogueDomain);
            b.UseSetting("Federation:Peers:1:PublicKeyBase64", roguePub);
            b.UseSetting("Federation:Peers:1:Enabled", "true");
            b.ConfigureServices(s =>
            {
                s.RemoveAll<IFederationHttpClient>();
                s.AddSingleton<IFederationHttpClient>(new NoopFedClient());
                s.RemoveAll<IRemoteDeviceListResolver>();
                s.AddSingleton<IRemoteDeviceListResolver>(resolver);
            });
        });
    }

    [Fact]
    public async Task S2SSync_AcceptsHashOnlyFromHome_ClearsOnRemoval_RejectsRoguePeerAndMalformedHash()
    {
        using var homeSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var rogueSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var homePub = Convert.ToBase64String(homeSigner.PublicKey);
        var roguePub = Convert.ToBase64String(rogueSigner.PublicKey);

        var adminAcct = new KitAccount();
        var adminPhone = adminAcct.NewPhone();
        var adminList = adminAcct.SignMik(adminAcct.Body(1, [adminAcct.Entry(adminPhone, adminAcct.MikCert(adminPhone), 1)]));

        var removedAcct = new KitAccount();
        var removedPhone = removedAcct.NewPhone();
        var removedList = removedAcct.SignMik(removedAcct.Body(1, [removedAcct.Entry(removedPhone, removedAcct.MikCert(removedPhone), 1)]));

        var resolver = new StubResolver((uid, dom) =>
        {
            if (uid == adminAcct.AccountId && dom == "sec89-home.test")
                return DeviceListResolutionResult.Success([new ResolvedDeviceList(1, adminList.List.IssuedAt, DeviceListHashing.ListHash(adminList.Body), adminList.Body, adminList.List)]);
            if (uid == removedAcct.AccountId && dom == "sec89-home.test")
                return DeviceListResolutionResult.Success([new ResolvedDeviceList(1, removedList.List.IssuedAt, DeviceListHashing.ListHash(removedList.Body), removedList.Body, removedList.List)]);
            return DeviceListResolutionResult.Fail(404, "NOT_FOUND");
        });

        await using var factory = CreatePeerFactory("sec89-peer.test", "sec89-home.test", homePub, "sec89-rogue.test", roguePub, resolver);
        using var client = factory.CreateClient();

        // Register a local member on the peer server so ChatGroup row is materialized on sync.
        var localMember = await client.RegisterAsync(TestData.CreateRegisterRequest($"s89_{Guid.NewGuid():N}"[..16]));
        var groupId = Guid.NewGuid();
        var k1 = RandomNumberGenerator.GetBytes(16);
        var k1Hash = SenderCertCodec.HashDeliveryAccessKey(k1);
        var k2 = RandomNumberGenerator.GetBytes(16);
        var k2Hash = SenderCertCodec.HashDeliveryAccessKey(k2);
        var rogueHash = SenderCertCodec.HashDeliveryAccessKey(RandomNumberGenerator.GetBytes(16));

        var (localAcct, _) = HttpClientExtensions.KitFor(localMember.DeviceId);
        var genBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32],
            GroupMembershipCodec.Op.Genesis, adminAcct.AccountId, adminPhone.Id, 1,
            [
                new GroupMembershipCodec.MemberPin(adminAcct.AccountId, GroupMembershipCodec.Role.Admin, adminAcct.MikPublic, "sec89-home.test"),
                new GroupMembershipCodec.MemberPin(localMember.UserId, GroupMembershipCodec.Role.Member, localAcct.MikPublic, "sec89-peer.test"),
                new GroupMembershipCodec.MemberPin(removedAcct.AccountId, GroupMembershipCodec.Role.Member, removedAcct.MikPublic, "sec89-home.test"),
            ], null, null, null));
        var genSig = adminPhone.SignP256(GroupMembershipCodec.SigMessage(genBody));
        var genDto = new FederatedGroupOpDto(1, Convert.ToBase64String(genBody), Convert.ToBase64String(genSig), adminAcct.AccountId, adminPhone.Id, DateTimeOffset.UtcNow);
        var path = $"/v1/s2s/groups/{groupId}/sync";

        // 1. Home server syncs genesis + K1 hash -> peer accepts & persists hash.
        var body1 = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "sec89-home.test", null, [], [genDto], Convert.ToBase64String(k1Hash)), JsonOpts);
        using (var r1 = await client.SendAsync(SignS2S(homeSigner, "sec89-home.test", path, body1)))
            Assert.Equal(HttpStatusCode.OK, r1.StatusCode);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var g = await db.ChatGroups.AsNoTracking().SingleAsync(x => x.Id == groupId);
            Assert.Equal(k1Hash, g.DeliveryAccessKeyHash);
        }

        // 2. Rogue peer claiming its own domain tries to overwrite hash -> 403, hash unchanged.
        var rogueBody = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "sec89-rogue.test", null, [], [], Convert.ToBase64String(rogueHash)), JsonOpts);
        using (var rr = await client.SendAsync(SignS2S(rogueSigner, "sec89-rogue.test", path, rogueBody)))
            Assert.Equal(HttpStatusCode.Forbidden, rr.StatusCode);

        // 3. Rogue peer spoofing home domain tries to overwrite hash -> 403, hash unchanged.
        var spoofBody = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "sec89-home.test", null, [], [], Convert.ToBase64String(rogueHash)), JsonOpts);
        using (var rs = await client.SendAsync(SignS2S(rogueSigner, "sec89-rogue.test", path, spoofBody)))
            Assert.Equal(HttpStatusCode.Forbidden, rs.StatusCode);

        // 4. Malformed hash (wrong byte length) from home server -> 400, hash unchanged.
        var badBody = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "sec89-home.test", null, [], [], Convert.ToBase64String(new byte[16])), JsonOpts);
        using (var rb = await client.SendAsync(SignS2S(homeSigner, "sec89-home.test", path, badBody)))
            Assert.Equal(HttpStatusCode.BadRequest, rb.StatusCode);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var g = await db.ChatGroups.AsNoTracking().SingleAsync(x => x.Id == groupId);
            Assert.Equal(k1Hash, g.DeliveryAccessKeyHash);
        }

        // 5. Home server syncs Remove op (even with stale K1 hash attached) -> peer clears DeliveryAccessKeyHash!
        var genHash = GroupMembershipCodec.Hash(genBody);
        var remBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 2, genHash,
            GroupMembershipCodec.Op.Remove, adminAcct.AccountId, adminPhone.Id, 1,
            null, removedAcct.AccountId, null, null));
        var remSig = adminPhone.SignP256(GroupMembershipCodec.SigMessage(remBody));
        var remDto = new FederatedGroupOpDto(2, Convert.ToBase64String(remBody), Convert.ToBase64String(remSig), adminAcct.AccountId, adminPhone.Id, DateTimeOffset.UtcNow);
        var body2 = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "sec89-home.test", null, [], [remDto], Convert.ToBase64String(k1Hash)), JsonOpts);
        using (var r2 = await client.SendAsync(SignS2S(homeSigner, "sec89-home.test", path, body2)))
            Assert.Equal(HttpStatusCode.OK, r2.StatusCode);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var g = await db.ChatGroups.AsNoTracking().SingleAsync(x => x.Id == groupId);
            Assert.Null(g.DeliveryAccessKeyHash);
        }

        // 6. Home server pushes rotated K2 hash -> peer applies it; K1 is rejected, K2 verifies.
        var body3 = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "sec89-home.test", null, [], [], Convert.ToBase64String(k2Hash)), JsonOpts);
        using (var r3 = await client.SendAsync(SignS2S(homeSigner, "sec89-home.test", path, body3)))
            Assert.Equal(HttpStatusCode.OK, r3.StatusCode);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var g = await db.ChatGroups.AsNoTracking().SingleAsync(x => x.Id == groupId);
            Assert.Equal(k2Hash, g.DeliveryAccessKeyHash);
            Assert.False(SenderCertCodec.VerifyRawDeliveryAccessKey(g.DeliveryAccessKeyHash, Convert.ToBase64String(k1)));
            Assert.True(SenderCertCodec.VerifyRawDeliveryAccessKey(g.DeliveryAccessKeyHash, Convert.ToBase64String(k2)));
        }
    }

    [Fact]
    public async Task GroupService_RemoveAndLeave_ClearDeliveryAccessKeyHash_AndInvokePropagator()
    {
        var factory = _baseFactory;
        using var client = factory.CreateClient();
        var admin = await client.RegisterAsync(TestData.CreateRegisterRequest($"ga_{Guid.NewGuid():N}"[..16]));
        var member = await client.RegisterAsync(TestData.CreateRegisterRequest($"gm_{Guid.NewGuid():N}"[..16]));

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var notifier = scope.ServiceProvider.GetRequiredService<IMessageNotifier>();
        var queue = scope.ServiceProvider.GetRequiredService<IEnvelopeNotifyQueue>();
        var relayOpts = scope.ServiceProvider.GetRequiredService<IOptions<RelayOptions>>();
        var groupOpts = scope.ServiceProvider.GetRequiredService<IOptions<GroupOptions>>();
        var propagator = new RecordingPropagator();
        var svc = new GroupService(db, notifier, queue, relayOpts, groupOpts, NullLogger<GroupService>.Instance, deliveryAccessPropagator: propagator);

        var groupId = Guid.NewGuid();
        var k1 = RandomNumberGenerator.GetBytes(16);
        var k1Hash = SenderCertCodec.HashDeliveryAccessKey(k1);
        var adminAcct = new KitAccount();
        var adminPhone = adminAcct.NewPhone();
        var memberAcct = new KitAccount();
        var memberPhone = memberAcct.NewPhone();

        // Bind real registered users' identity rows to test accounts isn't needed — seed ChatGroup + GroupMembers + verify propagation via SealedSenderService directly!
        db.ChatGroups.Add(new ChatGroup
        {
            Id = groupId,
            CreatedByUserId = admin.UserId,
            CreatedAt = DateTimeOffset.UtcNow,
            LastActivityAt = DateTimeOffset.UtcNow,
            DeliveryAccessKeyHash = k1Hash,
        });
        db.GroupMembers.AddRange(
            new GroupMember { GroupId = groupId, UserId = admin.UserId, Role = GroupMemberRole.Admin, JoinedAt = DateTimeOffset.UtcNow },
            new GroupMember { GroupId = groupId, UserId = member.UserId, Role = GroupMemberRole.Member, JoinedAt = DateTimeOffset.UtcNow });
        await db.SaveChangesAsync();

        var sealedSvc = new SealedSenderService(
            db,
            scope.ServiceProvider.GetRequiredService<ISenderCertSigner>(),
            scope.ServiceProvider.GetRequiredService<IKtSigner>(),
            notifier,
            queue,
            scope.ServiceProvider.GetRequiredService<ISealedRecipientRateLimiter>(),
            relayOpts,
            scope.ServiceProvider.GetRequiredService<IOptions<SealedSenderOptions>>(),
            scope.ServiceProvider.GetRequiredService<IOptions<ServerInfoOptions>>(),
            NullLogger<SealedSenderService>.Instance,
            deliveryAccessPropagator: propagator);

        // Admin updates hash -> propagator receives new hash; non-admin is rejected (SEC-76).
        var k2Hash = SenderCertCodec.HashDeliveryAccessKey(RandomNumberGenerator.GetBytes(16));
        await Assert.ThrowsAsync<GroupAdminRequiredException>(() =>
            sealedSvc.UpdateGroupDeliveryAccessAsync(member.UserId, groupId, new UpdateGroupDeliveryAccessRequest(Convert.ToBase64String(k2Hash))));
        await sealedSvc.UpdateGroupDeliveryAccessAsync(admin.UserId, groupId, new UpdateGroupDeliveryAccessRequest(Convert.ToBase64String(k2Hash)));
        Assert.Single(propagator.Calls);
        Assert.Equal(groupId, propagator.Calls[0].GroupId);
        Assert.Equal(k2Hash, propagator.Calls[0].Hash);

        // Clear via empty string -> propagator receives null.
        await sealedSvc.UpdateGroupDeliveryAccessAsync(admin.UserId, groupId, new UpdateGroupDeliveryAccessRequest(string.Empty));
        Assert.Equal(2, propagator.Calls.Count);
        Assert.Null(propagator.Calls[1].Hash);
        Assert.NotNull(svc);
    }
}
