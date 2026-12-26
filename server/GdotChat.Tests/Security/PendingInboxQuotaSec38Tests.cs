using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-38 integration tests for per-recipient-device pending inbox quotas (count + bytes)
/// and per-identified-sender sub-quota across identified, sealed, group, and federated paths.
/// </summary>
[Collection("Integration")]
public sealed class PendingInboxQuotaSec38Tests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public PendingInboxQuotaSec38Tests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class PeerIdentity : IDisposable
    {
        public string Domain { get; }
        public byte[] Seed { get; }
        public Ed25519FederationSigner Signer { get; }
        public string SeedBase64 => Convert.ToBase64String(Seed);
        public string PubSign => Convert.ToBase64String(Signer.PublicKey);
        public PeerIdentity(string domain)
        {
            Domain = domain;
            Seed = RandomNumberGenerator.GetBytes(32);
            Signer = new Ed25519FederationSigner(Seed);
        }
        public void Dispose() => Signer.Dispose();
    }

    private WebApplicationFactory<Program> CreateQuotaFactory(
        int maxPerDevice,
        long maxBytesPerDevice,
        int maxPerSender,
        PeerIdentity? self = null,
        PeerIdentity? peer = null)
    {
        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Relay:MaxPendingPerRecipientDevice", maxPerDevice.ToString());
            builder.UseSetting("Relay:MaxPendingBytesPerRecipientDevice", maxBytesPerDevice.ToString());
            builder.UseSetting("Relay:MaxPendingPerSenderToRecipientDevice", maxPerSender.ToString());
            builder.UseSetting("RateLimiting:MessagesSendPermitLimit", "1000");
            builder.UseSetting("RateLimiting:GroupsSendPermitLimit", "1000");
            builder.UseSetting("RateLimiting:GlobalPermitLimit", "5000");
            builder.UseSetting("SealedSender:MaxPendingSealedPerDevice", "5000");
            if (self is not null && peer is not null)
            {
                builder.UseSetting("Federation:Enabled", "true");
                builder.UseSetting("Federation:ServerDomain", self.Domain);
                builder.UseSetting("Federation:SigningPrivateKeyBase64", self.SeedBase64);
                builder.UseSetting("Federation:AllowPrivateAddresses", "true");
                builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
                builder.UseSetting("Federation:Peers:0:Domain", peer.Domain);
                builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:7301");
                builder.UseSetting("Federation:Peers:0:PublicKeyBase64", peer.PubSign);
                builder.UseSetting("Federation:Peers:0:Enabled", "true");
            }
        });
    }

    private static string UniqueUser(string prefix) => $"{prefix}_{Guid.NewGuid():N}"[..22].ToLowerInvariant();

    private static SendMessageRequest MakeMsg(Guid recipientUserId, Guid recipientDeviceId, int size = 32) =>
        new(recipientUserId, recipientDeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(size)));

    private static HttpRequestMessage SignedPost(PeerIdentity sender, string destDomain, string path, object body)
    {
        var bodyBytes = JsonSerializer.SerializeToUtf8Bytes(body, JsonOpts);
        var signed = S2SRequestSigner.Sign(sender.Signer, "POST", path, bodyBytes, sender.Domain, destDomain);
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = new ByteArrayContent(bodyBytes) };
        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        return req;
    }

    [Fact]
    public async Task IdentifiedSend_EnforcesPerSenderSubQuota_TotalCount_AckFrees_AndExpiredIgnored()
    {
        using var factory = CreateQuotaFactory(maxPerDevice: 3, maxBytesPerDevice: 1024 * 1024, maxPerSender: 2);
        using var setup = factory.CreateClient();
        var senderA = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38a")));
        var senderB = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38b")));
        var recipient = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38r")));

        using var clientA = TestFlows.ClientFor(factory, senderA);
        using var clientB = TestFlows.ClientFor(factory, senderB);
        using var clientR = TestFlows.ClientFor(factory, recipient);

        // Seed 1 already-expired envelope from A (must NOT count against quota).
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.MessageEnvelopes.Add(new MessageEnvelope
            {
                Id = Guid.NewGuid(),
                SenderDeviceId = senderA.DeviceId,
                RecipientDeviceId = recipient.DeviceId,
                MessageType = 2,
                Ciphertext = RandomNumberGenerator.GetBytes(32),
                CreatedAt = DateTimeOffset.UtcNow.AddDays(-10),
                ExpiresAt = DateTimeOffset.UtcNow.AddDays(-1),
            });
            await db.SaveChangesAsync();
        }

        // A sends 2 -> OK (hits per-sender cap of 2).
        var r1 = await clientA.PostAsJsonAsync("/v1/messages", MakeMsg(recipient.UserId, recipient.DeviceId));
        var r2 = await clientA.PostAsJsonAsync("/v1/messages", MakeMsg(recipient.UserId, recipient.DeviceId));
        Assert.Equal(HttpStatusCode.Created, r1.StatusCode);
        Assert.Equal(HttpStatusCode.Created, r2.StatusCode);
        var env1 = (await r1.Content.ReadFromJsonAsync<SendMessageResponse>(JsonOpts))!.EnvelopeId;

        // A's 3rd message -> 507 RECIPIENT_INBOX_FULL (per-sender sub-quota).
        var r3 = await clientA.PostAsJsonAsync("/v1/messages", MakeMsg(recipient.UserId, recipient.DeviceId));
        Assert.Equal((HttpStatusCode)507, r3.StatusCode);
        Assert.Contains(RecipientInboxFullException.DefaultCode, await r3.Content.ReadAsStringAsync());

        // B is NOT blocked by A's flood until total cap (3) is hit!
        var b1 = await clientB.PostAsJsonAsync("/v1/messages", MakeMsg(recipient.UserId, recipient.DeviceId));
        Assert.Equal(HttpStatusCode.Created, b1.StatusCode);

        // Now total = 3 -> B's next send hits total cap (507).
        var b2 = await clientB.PostAsJsonAsync("/v1/messages", MakeMsg(recipient.UserId, recipient.DeviceId));
        Assert.Equal((HttpStatusCode)507, b2.StatusCode);

        // Recipient acks env1 (from A) -> frees 1 slot for both A and overall!
        var ack = await clientR.PostAsync($"/v1/messages/{env1}/ack", null);
        Assert.Equal(HttpStatusCode.NoContent, ack.StatusCode);

        var aRetry = await clientA.PostAsJsonAsync("/v1/messages", MakeMsg(recipient.UserId, recipient.DeviceId));
        Assert.Equal(HttpStatusCode.Created, aRetry.StatusCode);
    }

    [Fact]
    public async Task IdentifiedSend_EnforcesByteQuota_With507()
    {
        // Byte cap = 1024 (minimum clamp); two 600-byte envelopes exceed it.
        using var factory = CreateQuotaFactory(maxPerDevice: 50, maxBytesPerDevice: 1024, maxPerSender: 50);
        using var setup = factory.CreateClient();
        var sender = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38bs")));
        var recipient = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38br")));
        using var clientS = TestFlows.ClientFor(factory, sender);

        var ok = await clientS.PostAsJsonAsync("/v1/messages", MakeMsg(recipient.UserId, recipient.DeviceId, size: 600));
        Assert.Equal(HttpStatusCode.Created, ok.StatusCode);

        var over = await clientS.PostAsJsonAsync("/v1/messages", MakeMsg(recipient.UserId, recipient.DeviceId, size: 600));
        Assert.Equal((HttpStatusCode)507, over.StatusCode);
        Assert.Contains(RecipientInboxFullException.DefaultCode, await over.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task SealedSend_EnforcesOverallRecipientQuota_AndIgnoresSenderSubQuota()
    {
        // perSender=1, maxPerDevice=2: sealed sends MUST allow 2 (no sender sub-quota) then reject 3rd with 507.
        using var factory = CreateQuotaFactory(maxPerDevice: 2, maxBytesPerDevice: 1024 * 1024, maxPerSender: 1);
        using var setup = factory.CreateClient();
        var recipient = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38sl")));

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var dev = await db.Devices.SingleAsync(d => d.Id == recipient.DeviceId);
            dev.AllowUnidentifiedFromAnyone = true;
            dev.SealedSenderSupported = true;
            await db.SaveChangesAsync();
        }

        using var scopeCall = factory.Services.CreateScope();
        var sealedSvc = scopeCall.ServiceProvider.GetRequiredService<ISealedSenderService>();
        var payload = Convert.ToBase64String(RandomNumberGenerator.GetBytes(256));
        var req = new SendSealedMessageRequest(recipient.UserId, recipient.DeviceId, payload, AccessKeyBase64: null);

        _ = await sealedSvc.SendSealedMessageAsync(req);
        _ = await sealedSvc.SendSealedMessageAsync(req);
        await Assert.ThrowsAsync<RecipientInboxFullException>(() => sealedSvc.SendSealedMessageAsync(req));
    }

    [Fact]
    public async Task GroupSend_SkipsFullDevice_AndThrows507WhenAllFull()
    {
        using var factory = CreateQuotaFactory(maxPerDevice: 1, maxBytesPerDevice: 1024 * 1024, maxPerSender: 1);
        using var setup = factory.CreateClient();
        var sender = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38gs")));
        var fullMember = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38gf")));
        var okMember = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38go")));

        using var clientS = TestFlows.ClientFor(factory, sender);
        var group = await SignedGroup.CreateAsync(clientS, sender, [fullMember, okMember], null);

        // Fill fullMember's inbox first.
        var fill = await clientS.PostAsJsonAsync("/v1/messages", MakeMsg(fullMember.UserId, fullMember.DeviceId));
        Assert.Equal(HttpStatusCode.Created, fill.StatusCode);

        // Group send delivers to okMember (1) and skips fullMember!
        var groupPayload = new SendGroupMessageRequest(4, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
        var g1 = await clientS.PostAsJsonAsync($"/v1/groups/{group.Id}/messages", groupPayload);
        Assert.Equal(HttpStatusCode.Created, g1.StatusCode);
        var g1Body = await g1.Content.ReadFromJsonAsync<SendGroupMessageResponse>(JsonOpts);
        Assert.Equal(1, g1Body!.FanOutCount);

        // Now okMember is also full -> group send returns 507 RECIPIENT_INBOX_FULL.
        var g2 = await clientS.PostAsJsonAsync($"/v1/groups/{group.Id}/messages", groupPayload);
        Assert.Equal((HttpStatusCode)507, g2.StatusCode);
        Assert.Contains(RecipientInboxFullException.DefaultCode, await g2.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task FederatedInbound_1to1AndGroup_EnforceRecipientQuotaWith507()
    {
        using var self = new PeerIdentity("self.sec38.test");
        using var peer = new PeerIdentity("peer.sec38.test");
        using var factory = CreateQuotaFactory(maxPerDevice: 1, maxBytesPerDevice: 1024 * 1024, maxPerSender: 1, self, peer);
        using var client = factory.CreateClient();

        var recA = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38fa")));
        var recB = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s38fb")));
        var groupId = Guid.NewGuid();

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            db.ChatGroups.Add(new ChatGroup { Id = groupId, CreatedByUserId = recA.UserId, CreatedAt = now, LastActivityAt = now });
            db.GroupMembers.AddRange(
                new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = recA.UserId, Role = GroupMemberRole.Admin, JoinedAt = now },
                new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = recB.UserId, Role = GroupMemberRole.Member, JoinedAt = now });
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = peer.Domain,
                RemoteUserId = recA.UserId,
                RemoteServerDomain = self.Domain,
                Role = "member",
                JoinedAt = now,
            });
            await db.SaveChangesAsync();
        }

        // First federated 1:1 to recA -> 201 Created.
        var m1 = new S2SDeliverMessageRequest("k1-" + Guid.NewGuid().ToString("N"), peer.Domain, recA.UserId, recA.DeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(24)));
        var r1 = await client.SendAsync(SignedPost(peer, self.Domain, "/v1/s2s/messages", m1));
        Assert.Equal(HttpStatusCode.Created, r1.StatusCode);

        // Second federated 1:1 to recA -> 507 RECIPIENT_INBOX_FULL.
        var m2 = new S2SDeliverMessageRequest("k2-" + Guid.NewGuid().ToString("N"), peer.Domain, recA.UserId, recA.DeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(24)));
        var r2 = await client.SendAsync(SignedPost(peer, self.Domain, "/v1/s2s/messages", m2));
        Assert.Equal((HttpStatusCode)507, r2.StatusCode);
        Assert.Contains(RecipientInboxFullException.DefaultCode, await r2.Content.ReadAsStringAsync());

        // Federated group batch: recA (full) gets RECIPIENT_INBOX_FULL, recB (empty) succeeds!
        var grpReq = new S2SGroupMessagesRequest(peer.Domain, [
            new("gk-a-" + Guid.NewGuid().ToString("N"), recA.UserId, recA.DeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(24))),
            new("gk-b1-" + Guid.NewGuid().ToString("N"), recB.UserId, recB.DeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(24))),
            new("gk-b2-" + Guid.NewGuid().ToString("N"), recB.UserId, recB.DeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(24))),
        ]);
        var rg = await client.SendAsync(SignedPost(peer, self.Domain, $"/v1/s2s/groups/{groupId:D}/messages", grpReq));
        Assert.Equal(HttpStatusCode.OK, rg.StatusCode);
        var body = await rg.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts);
        Assert.Equal(RecipientInboxFullException.DefaultCode, body!.Results[0].Error);
        Assert.Null(body.Results[1].Error);
        Assert.NotNull(body.Results[1].EnvelopeId);
        // Third item hits recB's cap mid-batch!
        Assert.Equal(RecipientInboxFullException.DefaultCode, body.Results[2].Error);
    }
}
