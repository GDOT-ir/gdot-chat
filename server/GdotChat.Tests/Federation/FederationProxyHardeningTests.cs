using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

public sealed class FederationDevicePeerRateLimiterUnitTests
{
    private sealed class MutableTimeProvider : TimeProvider
    {
        private DateTimeOffset _utcNow;

        public MutableTimeProvider(DateTimeOffset initialUtcNow) => _utcNow = initialUtcNow;

        public override DateTimeOffset GetUtcNow() => _utcNow;

        public void Advance(TimeSpan delta) => _utcNow += delta;
    }

    private sealed class StaticOptionsMonitor<T> : IOptionsMonitor<T>
    {
        public StaticOptionsMonitor(T value) => CurrentValue = value;
        public T CurrentValue { get; set; }
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    [Fact]
    public void TryAcquire_EnforcesPerDevicePerPeerPerCategory_AndIsolatesPeersAndDevices()
    {
        var clock = new MutableTimeProvider(new DateTimeOffset(2026, 12, 19, 12, 0, 0, TimeSpan.Zero));
        var opts = new FederationOptions
        {
            PerDevicePerPeerLookupPerMinute = 2,
            PerDevicePerPeerSendPerMinute = 1,
            PerDevicePerPeerMediaPerMinute = 1,
            DevicePeerRateLimitWindowSeconds = 60,
        };
        var limiter = new FederationDevicePeerRateLimiter(new StaticOptionsMonitor<FederationOptions>(opts), clock);

        var dev1 = Guid.NewGuid();
        var dev2 = Guid.NewGuid();

        // Device 1 exhausts Lookup quota on peer-b.local
        Assert.True(limiter.TryAcquire(dev1, "peer-b.local", FederationRateLimitCategory.Lookup).Allowed);
        clock.Advance(TimeSpan.FromSeconds(5));
        Assert.True(limiter.TryAcquire(dev1, "peer-b.local", FederationRateLimitCategory.Lookup).Allowed);

        var blocked = limiter.TryAcquire(dev1, "peer-b.local", FederationRateLimitCategory.Lookup);
        Assert.False(blocked.Allowed);
        Assert.InRange(blocked.RetryAfterSeconds, 54, 56);

        // Same Device 1 can still hit a different peer (peer-c.local)
        Assert.True(limiter.TryAcquire(dev1, "peer-c.local", FederationRateLimitCategory.Lookup).Allowed);

        // Same Device 1 can still hit a different category (Send) on peer-b.local
        Assert.True(limiter.TryAcquire(dev1, "peer-b.local", FederationRateLimitCategory.Send).Allowed);
        Assert.False(limiter.TryAcquire(dev1, "peer-b.local", FederationRateLimitCategory.Send).Allowed);

        // Different Device 2 can still hit peer-b.local unaffected
        Assert.True(limiter.TryAcquire(dev2, "peer-b.local", FederationRateLimitCategory.Lookup).Allowed);
        Assert.True(limiter.TryAcquire(dev2, "peer-b.local", FederationRateLimitCategory.Lookup).Allowed);

        // After the sliding window elapses, Device 1 is allowed again
        clock.Advance(TimeSpan.FromSeconds(61));
        Assert.True(limiter.TryAcquire(dev1, "peer-b.local", FederationRateLimitCategory.Lookup).Allowed);
    }

    [Fact]
    public void TryAcquire_BoundedEviction_CapsBucketCount()
    {
        var clock = new MutableTimeProvider(new DateTimeOffset(2026, 12, 19, 12, 0, 0, TimeSpan.Zero));
        var opts = new FederationOptions
        {
            PerDevicePerPeerLookupPerMinute = 5,
            DevicePeerRateLimitWindowSeconds = 60,
            DevicePeerRateLimitMaxBuckets = 3,
        };
        var limiter = new FederationDevicePeerRateLimiter(new StaticOptionsMonitor<FederationOptions>(opts), clock);

        for (var i = 0; i < 10; i++)
        {
            clock.Advance(TimeSpan.FromMilliseconds(10));
            Assert.True(limiter.TryAcquire(Guid.NewGuid(), $"peer-{i}.local", FederationRateLimitCategory.Lookup).Allowed);
            Assert.True(limiter.BucketCount <= 3, $"Expected BucketCount <= 3, got {limiter.BucketCount}");
        }
    }

    [Fact]
    public void TryAcquireAll_IsAtomic_DoesNotChargeOtherPeersWhenOneIsLimited()
    {
        var clock = new MutableTimeProvider(new DateTimeOffset(2026, 12, 19, 12, 0, 0, TimeSpan.Zero));
        var opts = new FederationOptions
        {
            PerDevicePerPeerSendPerMinute = 1,
            DevicePeerRateLimitWindowSeconds = 60,
        };
        var limiter = new FederationDevicePeerRateLimiter(new StaticOptionsMonitor<FederationOptions>(opts), clock);
        var dev = Guid.NewGuid();

        // Exhaust peer-b.local
        Assert.True(limiter.TryAcquire(dev, "peer-b.local", FederationRateLimitCategory.Send).Allowed);

        // Multi-peer fan-out to [peer-b.local, peer-c.local] must fail on peer-b.local AND NOT consume peer-c.local
        var res = limiter.TryAcquireAll(dev, ["peer-c.local", "peer-b.local"], FederationRateLimitCategory.Send, out var limitedPeer);
        Assert.False(res.Allowed);
        Assert.Equal("peer-b.local", limitedPeer);

        // peer-c.local must still have its full quota of 1
        Assert.True(limiter.TryAcquire(dev, "peer-c.local", FederationRateLimitCategory.Send).Allowed);
    }
}

[Collection("Integration")]
public sealed class FederationProxyHardeningTests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederationProxyHardeningTests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class CountingStubFederationHttpClient : IFederationHttpClient
    {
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

            if (pathAndQuery.StartsWith("/v1/s2s/users/", StringComparison.Ordinal) &&
                !pathAndQuery.EndsWith("/prekeys", StringComparison.Ordinal))
            {
                var lookup = new S2SUserLookupResponse(
                    UserId: Guid.NewGuid(),
                    Username: "bob",
                    ServerDomain: targetPeerDomain,
                    ServerId: targetPeerDomain,
                    LatestDeviceList: null,
                    KtInclusion: null,
                    KtCheckpoint: null,
                    ServerInfo: new FederationServerInfoDto(
                        ProtocolVersion: 1,
                        Enabled: true,
                        ServerDomain: targetPeerDomain,
                        ServerId: targetPeerDomain,
                        FederationPublicKey: Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)),
                        KtPublicKey: string.Empty,
                        SenderCertPublicKey: null,
                        LibSignalTrustRootPublicKey: null,
                        KtWitnesses: Array.Empty<FederationWitnessDto>(),
                        KtWitnessQuorum: 0,
                        CaPins: Array.Empty<string>()));
                return Task.FromResult(new S2SHttpResult(true, 200, JsonSerializer.Serialize(lookup, JsonOpts)));
            }

            if (pathAndQuery.EndsWith("/prekeys", StringComparison.Ordinal))
            {
                var bundles = new S2SPreKeyBundlesResponse(Guid.NewGuid(), targetPeerDomain, new List<PreKeyBundleDto>());
                return Task.FromResult(new S2SHttpResult(true, 200, JsonSerializer.Serialize(bundles, JsonOpts)));
            }

            if (pathAndQuery == "/v1/s2s/messages")
            {
                var delivered = new S2SDeliverMessageResponse(Guid.NewGuid(), false);
                return Task.FromResult(new S2SHttpResult(true, 200, JsonSerializer.Serialize(delivered, JsonOpts)));
            }

            if (pathAndQuery.Contains("/ops", StringComparison.Ordinal))
            {
                var ops = new S2SGroupOpsResponse(
                    Guid.NewGuid(),
                    targetPeerDomain,
                    new List<FederatedGroupMemberRouteDto>(),
                    new List<FederatedGroupOpDto>());
                return Task.FromResult(new S2SHttpResult(true, 200, JsonSerializer.Serialize(ops, JsonOpts)));
            }

            return Task.FromResult(new S2SHttpResult(true, 200, "{}"));
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery));
            return Task.FromResult(new S2SBinaryResult(true, 200, new byte[] { 1, 2, 3, 4 }, "application/octet-stream"));
        }

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery));
            var payload = new byte[] { 1, 2, 3, 4 };
            return Task.FromResult(S2SStreamResult.Success(
                200,
                new MemoryStream(payload, writable: false),
                payload.LongLength,
                "application/octet-stream"));
        }
    }

    private WebApplicationFactory<Program> CreateHardenedFactory(
        CountingStubFederationHttpClient stubHttp,
        params (string Key, string Value)[] extraSettings)
    {
        var serverSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        var peerBPub = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        var peerCPub = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", "alpha.local");
            builder.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");

            builder.UseSetting("Federation:Peers:0:Domain", "peer-b.local");
            builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5998");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", peerBPub);
            builder.UseSetting("Federation:Peers:0:Enabled", "true");

            builder.UseSetting("Federation:Peers:1:Domain", "peer-c.local");
            builder.UseSetting("Federation:Peers:1:BaseUrl", "http://127.0.0.1:5999");
            builder.UseSetting("Federation:Peers:1:PublicKeyBase64", peerCPub);
            builder.UseSetting("Federation:Peers:1:Enabled", "true");

            foreach (var (k, v) in extraSettings)
                builder.UseSetting(k, v);

            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IFederationHttpClient>();
                services.AddSingleton<IFederationHttpClient>(stubHttp);
            });
        });
    }

    private static async Task<string> MintScopedTokenAsync(
        WebApplicationFactory<Program> factory,
        Guid userId,
        Guid deviceId,
        IReadOnlyCollection<string> scopes)
    {
        await using var scope = factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var jwt = scope.ServiceProvider.GetRequiredService<IJwtTokenService>();
        var user = await db.Users.FirstAsync(u => u.Id == userId);
        var device = await db.Devices.FirstAsync(d => d.Id == deviceId);
        return jwt.CreateAccessToken(user, device, scopes);
    }

    [Fact]
    public async Task PendingDevice_IsBlockedOnAll7OperationalEndpoints_ButCanReadStatus()
    {
        var stub = new CountingStubFederationHttpClient();
        using var factory = CreateHardenedFactory(stub);
        using var client = factory.CreateClient();

        var auth = await client.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));

        // Mark device as Pending in DB so Program.cs OnTokenValidated attaches gdot_device_pending = "1".
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var device = await db.Devices.FirstAsync(d => d.Id == auth.DeviceId);
            device.State = DeviceState.Pending;
            device.ActivatesAt = DateTimeOffset.UtcNow.AddHours(1);
            await db.SaveChangesAsync();
        }

        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", auth.AccessToken);

        // 1. GET /v1/federation/status remains readable for pending devices
        var statusRes = await client.GetAsync("/v1/federation/status");
        Assert.Equal(HttpStatusCode.OK, statusRes.StatusCode);

        // 2-8. All 7 operational endpoints return 403 DEVICE_PENDING without dialing _httpClient
        var groupId = Guid.NewGuid();
        var attachmentId = Guid.NewGuid();

        var attReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/federation/attachments/peer-b.local/{attachmentId}");
        attReq.Headers.Add(FederationAttachmentToken.HeaderName, "dummy-token");

        var responses = new List<(string Name, HttpResponseMessage Res)>
        {
            ("lookup", await client.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local")),
            ("prekeys", await client.GetAsync($"/v1/federation/prekeys?serverDomain=peer-b.local&userId={Guid.NewGuid()}")),
            ("messages", await client.PostAsJsonAsync("/v1/federation/messages", new FederatedSendMessageRequest(
                "peer-b.local", Guid.NewGuid(), Guid.NewGuid(), 3, TestData.B64(32), false))),
            ("attachments", await client.SendAsync(attReq)),
            ("groups-sync", await client.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
                groupId, null,
                new List<FederatedGroupMemberRouteDto>
                {
                    new(auth.UserId, "alpha.local", "admin", true),
                    new(Guid.NewGuid(), "peer-b.local", "member", true),
                },
                Array.Empty<FederatedGroupOpDto>()))),
            ("groups-ops", await client.GetAsync($"/v1/federation/groups/{groupId}/ops?homeServerDomain=peer-b.local")),
            ("groups-messages", await client.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages", new FederatedGroupSendRequest(
                new List<FederatedGroupMessageEnvelopeDto>
                {
                    new("peer-b.local", Guid.NewGuid(), Guid.NewGuid(), 4, TestData.B64(32), false, null, "m1"),
                }))),
        };

        foreach (var (name, res) in responses)
        {
            var body = await res.Content.ReadAsStringAsync();
            Assert.True(
                res.StatusCode == HttpStatusCode.Forbidden && body.Contains("DEVICE_PENDING", StringComparison.Ordinal),
                $"Expected 403 DEVICE_PENDING on {name}, got {(int)res.StatusCode}: {body}");
        }

        Assert.Empty(stub.Calls);
    }

    [Fact]
    public async Task ScopePolicies_EnforcesMessagesScopeOnSendMediaAndGroupMutationEndpoints()
    {
        var stub = new CountingStubFederationHttpClient();
        using var factory = CreateHardenedFactory(stub);
        using var client = factory.CreateClient();

        var auth = await client.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));
        var usersOnlyToken = await MintScopedTokenAsync(factory, auth.UserId, auth.DeviceId, [AuthScopes.Users]);

        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", usersOnlyToken);

        // Users-scoped endpoints succeed
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/federation/status")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local")).StatusCode);

        // Messages-scoped endpoints return 403 Forbidden
        var groupId = Guid.NewGuid();
        var attReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/federation/attachments/peer-b.local/{Guid.NewGuid()}");
        attReq.Headers.Add(FederationAttachmentToken.HeaderName, "dummy-token");

        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/v1/federation/messages",
            new FederatedSendMessageRequest("peer-b.local", Guid.NewGuid(), Guid.NewGuid(), 3, TestData.B64(32), false))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.SendAsync(attReq)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/v1/federation/groups",
            new FederatedGroupSyncRequest(groupId, null, new List<FederatedGroupMemberRouteDto>
            {
                new(auth.UserId, "alpha.local", "admin", true),
            }, Array.Empty<FederatedGroupOpDto>()))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages",
            new FederatedGroupSendRequest(new List<FederatedGroupMessageEnvelopeDto>
            {
                new("peer-b.local", Guid.NewGuid(), Guid.NewGuid(), 4, TestData.B64(32), false, null, "m1"),
            }))).StatusCode);
    }

    [Fact]
    public async Task Layer2_FairShareLimiter_Returns429WithRetryAfter_IsolatesPeersAndDevices_AndNeverTripsCircuitBreaker()
    {
        var stub = new CountingStubFederationHttpClient();
        using var factory = CreateHardenedFactory(
            stub,
            ("Federation:PerDevicePerPeerLookupPerMinute", "2"),
            ("Federation:PerDevicePerPeerSendPerMinute", "1"));

        using var regClient = factory.CreateClient();
        var dev1 = await regClient.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));
        var dev2 = await regClient.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));

        using var c1 = factory.CreateClient();
        c1.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", dev1.AccessToken);

        using var c2 = factory.CreateClient();
        c2.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", dev2.AccessToken);

        // Device 1 makes 2 lookups to peer-b.local (allowed)
        Assert.Equal(HttpStatusCode.OK, (await c1.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await c1.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local")).StatusCode);
        Assert.Equal(2, stub.Calls.Count);

        // 3rd lookup from Device 1 to peer-b.local -> 429 with Retry-After, does NOT dial _httpClient
        var limitedRes = await c1.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local");
        Assert.Equal(HttpStatusCode.TooManyRequests, limitedRes.StatusCode);
        Assert.True(limitedRes.Headers.TryGetValues("Retry-After", out var retryVals));
        Assert.True(int.TryParse(retryVals.FirstOrDefault(), out var retryAfter) && retryAfter >= 1);

        var limitedBody = await limitedRes.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(limitedBody);
        Assert.Equal("FEDERATION_PEER_RATE_LIMITED", doc.RootElement.GetProperty("error").GetString());
        Assert.Equal("peer-b.local", doc.RootElement.GetProperty("peer").GetString());
        Assert.Equal(2, stub.Calls.Count); // _httpClient was NOT called

        // PeerCircuitBreaker for peer-b.local must remain completely untouched ("closed", 0 failures)
        var cb = factory.Services.GetRequiredService<IPeerCircuitBreaker>();
        var snapshot = cb.GetSnapshot("peer-b.local");
        Assert.Equal("closed", snapshot.State);
        Assert.Equal(0, snapshot.ConsecutiveFailures);

        // Same Device 1 can still look up peer-c.local unaffected!
        Assert.Equal(HttpStatusCode.OK, (await c1.GetAsync("/v1/federation/lookup?handle=bob@peer-c.local")).StatusCode);

        // Different Device 2 can still look up peer-b.local unaffected!
        Assert.Equal(HttpStatusCode.OK, (await c2.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local")).StatusCode);

        // Multi-peer group fan-out checks fair-share BEFORE writing outbox or calling _httpClient
        var groupId = Guid.NewGuid();
        var peerBUserId = Guid.NewGuid();
        var peerCUserId = Guid.NewGuid();
        using (var seedScope = factory.Services.CreateScope())
        {
            var sdb = seedScope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            sdb.ChatGroups.Add(new ChatGroup
            {
                Id = groupId,
                CreatedByUserId = dev1.UserId,
                CreatedAt = now,
                LastActivityAt = now,
            });
            sdb.GroupMembers.Add(new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = dev1.UserId,
                Role = GroupMemberRole.Admin,
                JoinedAt = now,
            });
            sdb.FederatedGroupRoutes.AddRange(
                new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = groupId, HomeServerDomain = "alpha.local", RemoteUserId = peerBUserId, RemoteServerDomain = "peer-b.local", Role = "member", JoinedAt = now },
                new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = groupId, HomeServerDomain = "alpha.local", RemoteUserId = peerCUserId, RemoteServerDomain = "peer-c.local", Role = "member", JoinedAt = now });
            await sdb.SaveChangesAsync();
        }
        var send1 = await c1.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages", new FederatedGroupSendRequest(
            new List<FederatedGroupMessageEnvelopeDto>
            {
                new("peer-b.local", peerBUserId, Guid.NewGuid(), 4, TestData.B64(32), false, null, "g1"),
            }));
        Assert.Equal(HttpStatusCode.OK, send1.StatusCode);

        var callsBefore = stub.Calls.Count;
        var send2 = await c1.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages", new FederatedGroupSendRequest(
            new List<FederatedGroupMessageEnvelopeDto>
            {
                new("peer-b.local", peerBUserId, Guid.NewGuid(), 4, TestData.B64(32), false, null, "g2"),
                new("peer-c.local", peerCUserId, Guid.NewGuid(), 4, TestData.B64(32), false, null, "g3"),
            }));
        Assert.Equal(HttpStatusCode.TooManyRequests, send2.StatusCode);
        Assert.Equal(callsBefore, stub.Calls.Count);
    }

    [Fact]
    public async Task Layer1_PerDeviceAspNetRateLimit_ThrottlesNoisyDeviceWithoutAffectingOtherDevice()
    {
        var stub = new CountingStubFederationHttpClient();
        using var factory = CreateHardenedFactory(
            stub,
            ("RateLimits:FederationLookupPermitLimit", "2"),
            ("RateLimits:FederationLookupWindowSeconds", "3600"),
            ("Federation:PerDevicePerPeerLookupPerMinute", "100"));

        using var regClient = factory.CreateClient();
        var dev1 = await regClient.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));
        var dev2 = await regClient.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));

        using var c1 = factory.CreateClient();
        c1.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", dev1.AccessToken);

        using var c2 = factory.CreateClient();
        c2.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", dev2.AccessToken);

        Assert.Equal(HttpStatusCode.OK, (await c1.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await c1.GetAsync("/v1/federation/lookup?handle=bob@peer-c.local")).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c1.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local")).StatusCode);

        // Device 2 has its own DevicePartition and still succeeds
        Assert.Equal(HttpStatusCode.OK, (await c2.GetAsync("/v1/federation/lookup?handle=bob@peer-b.local")).StatusCode);
    }
}
