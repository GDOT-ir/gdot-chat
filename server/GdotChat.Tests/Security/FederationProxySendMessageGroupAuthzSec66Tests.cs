using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-66 real-PostgreSQL authorization tests for FederationProxyController.SendMessageAsync
/// when request.GroupId is non-null.
/// </summary>
[Collection("Integration")]
public sealed class FederationProxySendMessageGroupAuthzSec66Tests
{
    private const string OwnDomain = "sec66-home.example";
    private const string RoutedPeerDomain = "sec66-routed.example";
    private const string UnroutedPeerDomain = "sec66-unrouted.example";
    private const string OtherHomeDomain = "sec66-other-home.example";

    private readonly GdotChatWebApplicationFactory _factory;

    public FederationProxySendMessageGroupAuthzSec66Tests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    private sealed class RecordingFederationHttpClient : IFederationHttpClient
    {
        public ConcurrentQueue<(string Peer, string Path, string? IdempotencyKey)> Calls { get; } = new();

        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            string? jsonBody = null,
            string? idempotencyKey = null,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, pathAndQuery, idempotencyKey));
            var envId = Guid.NewGuid();
            return Task.FromResult(new S2SHttpResult(true, 200, $"{{\"envelopeId\":\"{envId}\"}}"));
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(new S2SBinaryResult(false, 403, Array.Empty<byte>(), ErrorMessage: "INVALID_DOWNLOAD_TOKEN"));

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(S2SStreamResult.Failure(403, "INVALID_DOWNLOAD_TOKEN"));
    }

    private (WebApplicationFactory<Program> Host, RecordingFederationHttpClient Stub) CreateHost()
    {
        using var routedSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var unroutedSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var otherHomeSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var stub = new RecordingFederationHttpClient();
        var serverSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

        var host = _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", OwnDomain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            builder.UseSetting("Federation:Peers:0:Domain", RoutedPeerDomain);
            builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5998");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(routedSigner.PublicKey));
            builder.UseSetting("Federation:Peers:0:Enabled", "true");
            builder.UseSetting("Federation:Peers:1:Domain", UnroutedPeerDomain);
            builder.UseSetting("Federation:Peers:1:BaseUrl", "http://127.0.0.1:5997");
            builder.UseSetting("Federation:Peers:1:PublicKeyBase64", Convert.ToBase64String(unroutedSigner.PublicKey));
            builder.UseSetting("Federation:Peers:1:Enabled", "true");
            builder.UseSetting("Federation:Peers:2:Domain", OtherHomeDomain);
            builder.UseSetting("Federation:Peers:2:BaseUrl", "http://127.0.0.1:5996");
            builder.UseSetting("Federation:Peers:2:PublicKeyBase64", Convert.ToBase64String(otherHomeSigner.PublicKey));
            builder.UseSetting("Federation:Peers:2:Enabled", "true");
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

    private static async Task<Guid> SeedGroupAsync(
        WebApplicationFactory<Program> host,
        Guid activeMemberId,
        Guid leftMemberId,
        string homeDomain = OwnDomain,
        bool retireRoutedPeer = false)
    {
        var groupId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;
        using var scope = host.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        db.ChatGroups.Add(new ChatGroup
        {
            Id = groupId,
            EncryptedMetadata = Encoding.UTF8.GetBytes("SEC66_META"),
            CreatedByUserId = activeMemberId,
            CreatedAt = now,
            LastActivityAt = now,
        });
        db.GroupMembers.AddRange(
            new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = activeMemberId,
                Role = GroupMemberRole.Admin,
                JoinedAt = now,
            },
            new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = leftMemberId,
                Role = GroupMemberRole.Member,
                JoinedAt = now.AddMinutes(-10),
                LeftAt = now.AddMinutes(-1),
            });
        db.FederatedGroupRoutes.AddRange(
            new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = homeDomain,
                RemoteUserId = activeMemberId,
                RemoteServerDomain = OwnDomain,
                Role = "admin",
                JoinedAt = now,
            },
            new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = homeDomain,
                RemoteUserId = Guid.NewGuid(),
                RemoteServerDomain = RoutedPeerDomain,
                Role = "member",
                JoinedAt = now.AddMinutes(-5),
                LeftAt = retireRoutedPeer ? now.AddMinutes(-1) : null,
            });
        await db.SaveChangesAsync();
        return groupId;
    }

    private static FederatedSendMessageRequest MakeRequest(string peer, Guid? groupId, string? cid = null) =>
        new(
            RecipientServerDomain: peer,
            RecipientUserId: Guid.NewGuid(),
            RecipientDeviceId: Guid.NewGuid(),
            MessageType: 3,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("SEC66_PAYLOAD")),
            ClientMessageId: cid ?? $"sec66-{Guid.NewGuid():N}",
            GroupId: groupId);

    [Fact]
    public async Task SendMessageAsync_WithGroupId_EnforcesMembershipAndRoute()
    {
        var (host, stub) = CreateHost();
        using var _ = host;
        var member = await RegisterAsync(host);
        var leftMember = await RegisterAsync(host);
        var outsider = await RegisterAsync(host);

        using var memberClient = TestFlows.ClientFor(host, member);
        using var leftClient = TestFlows.ClientFor(host, leftMember);
        using var outsiderClient = TestFlows.ClientFor(host, outsider);

        var groupId = await SeedGroupAsync(host, member.UserId, leftMember.UserId, homeDomain: OtherHomeDomain);
        var retiredGroupId = await SeedGroupAsync(host, member.UserId, leftMember.UserId, retireRoutedPeer: true);
        var missingGroupId = Guid.NewGuid();

        // 1. Non-member gets 404 GROUP_NOT_FOUND (same as missing group).
        var outsiderCid = $"out-{Guid.NewGuid():N}";
        var outsiderRes = await outsiderClient.PostAsJsonAsync("/v1/federation/messages", MakeRequest(RoutedPeerDomain, groupId, outsiderCid));
        Assert.Equal(HttpStatusCode.NotFound, outsiderRes.StatusCode);
        Assert.Contains("GROUP_NOT_FOUND", await outsiderRes.Content.ReadAsStringAsync());

        var missingRes = await outsiderClient.PostAsJsonAsync("/v1/federation/messages", MakeRequest(RoutedPeerDomain, missingGroupId));
        Assert.Equal(HttpStatusCode.NotFound, missingRes.StatusCode);
        Assert.Contains("GROUP_NOT_FOUND", await missingRes.Content.ReadAsStringAsync());

        // 2. Left member gets 404 GROUP_NOT_FOUND.
        var leftCid = $"left-{Guid.NewGuid():N}";
        var leftRes = await leftClient.PostAsJsonAsync("/v1/federation/messages", MakeRequest(RoutedPeerDomain, groupId, leftCid));
        Assert.Equal(HttpStatusCode.NotFound, leftRes.StatusCode);
        Assert.Contains("GROUP_NOT_FOUND", await leftRes.Content.ReadAsStringAsync());

        // 3. Active member sending to an enabled peer NOT routed for the group gets 403 GROUP_ROUTE_NOT_AUTHORIZED.
        var unroutedCid = $"unr-{Guid.NewGuid():N}";
        var unroutedRes = await memberClient.PostAsJsonAsync("/v1/federation/messages", MakeRequest(UnroutedPeerDomain, groupId, unroutedCid));
        Assert.Equal(HttpStatusCode.Forbidden, unroutedRes.StatusCode);
        Assert.Contains("GROUP_ROUTE_NOT_AUTHORIZED", await unroutedRes.Content.ReadAsStringAsync());

        // 4. Active member sending to a peer with only a retired (LeftAt != null) route gets 403.
        var retiredCid = $"ret-{Guid.NewGuid():N}";
        var retiredRes = await memberClient.PostAsJsonAsync("/v1/federation/messages", MakeRequest(RoutedPeerDomain, retiredGroupId, retiredCid));
        Assert.Equal(HttpStatusCode.Forbidden, retiredRes.StatusCode);
        Assert.Contains("GROUP_ROUTE_NOT_AUTHORIZED", await retiredRes.Content.ReadAsStringAsync());

        Assert.Empty(stub.Calls);

        // 5. Active member sending with GroupId to routed RemoteServerDomain succeeds (200).
        var okRemoteCid = $"ok-rem-{Guid.NewGuid():N}";
        var okRemoteRes = await memberClient.PostAsJsonAsync("/v1/federation/messages", MakeRequest(RoutedPeerDomain, groupId, okRemoteCid));
        Assert.Equal(HttpStatusCode.OK, okRemoteRes.StatusCode);

        // 6. Active member sending with GroupId to routed HomeServerDomain succeeds (200).
        var okHomeCid = $"ok-home-{Guid.NewGuid():N}";
        var okHomeRes = await memberClient.PostAsJsonAsync("/v1/federation/messages", MakeRequest(OtherHomeDomain, groupId, okHomeCid));
        Assert.Equal(HttpStatusCode.OK, okHomeRes.StatusCode);

        // 7. Standard 1:1 send with GroupId == null continues to succeed (200), even for unrouted peers.
        var oneToOneCid = $"dm-{Guid.NewGuid():N}";
        var dmRes = await outsiderClient.PostAsJsonAsync("/v1/federation/messages", MakeRequest(UnroutedPeerDomain, groupId: null, oneToOneCid));
        Assert.Equal(HttpStatusCode.OK, dmRes.StatusCode);

        Assert.Equal(3, stub.Calls.Count);

        using var scope = host.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var deniedCids = new[] { outsiderCid, leftCid, unroutedCid, retiredCid };
        Assert.Equal(0, db.FederatedOutbox.AsNoTracking().Count(o => deniedCids.Contains(o.IdempotencyKey)));
        var allowedCids = new[] { okRemoteCid, okHomeCid, oneToOneCid };
        Assert.Equal(3, db.FederatedOutbox.AsNoTracking().Count(o => allowedCids.Contains(o.IdempotencyKey)));
    }
}
