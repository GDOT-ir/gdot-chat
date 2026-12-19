using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Infrastructure.Push;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace GdotChat.Tests.Integration;

/// <summary>
/// FEAT-04: isolated unit tests for <see cref="ApnsPushDispatcher"/> (ES256 JWT signing & caching,
/// HTTP/2 headers, content-free payloads, sandbox/production endpoints, error mapping),
/// <see cref="CompositePushDispatcher"/> routing, and real-Postgres <c>PushPlatform</c> persistence.
/// </summary>
[Collection("Integration")]
public sealed class ApnsPushDispatcherTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public ApnsPushDispatcherTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static (string Pem, ECDsa PublicKey) CreateEphemeralP256Key()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var pem = key.ExportPkcs8PrivateKeyPem();
        var pub = ECDsa.Create();
        pub.ImportSubjectPublicKeyInfo(key.ExportSubjectPublicKeyInfo(), out _);
        return (pem, pub);
    }

    private static byte[] Base64UrlDecode(string input)
    {
        var padded = input.Replace('-', '+').Replace('_', '/');
        switch (padded.Length % 4)
        {
            case 2: padded += "=="; break;
            case 3: padded += "="; break;
        }
        return Convert.FromBase64String(padded);
    }

    [Fact]
    public async Task ApnsPushDispatcher_SignsValidEs256Jwt_SendsHttp2ContentFreeWake_AndCachesJwt()
    {
        var (pem, pubKey) = CreateEphemeralP256Key();
        using var _ = pubKey;

        var now = new DateTimeOffset(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);
        var captured = new List<(HttpRequestMessage Request, string Body)>();
        var handler = new RecordingHttpHandler(async req =>
        {
            var body = req.Content is not null ? await req.Content.ReadAsStringAsync() : "";
            captured.Add((req, body));
            return new HttpResponseMessage(HttpStatusCode.OK);
        });

        using var http = new HttpClient(handler);
        using var dispatcher = new ApnsPushDispatcher(
            new ApnsPushOptions
            {
                Enabled = true,
                KeyPem = pem,
                KeyId = "KEY1234567",
                TeamId = "TEAM123456",
                BundleId = "com.amirmatin.GDOTchat",
                UseSandbox = false,
            },
            NullLogger<ApnsPushDispatcher>.Instance,
            http,
            () => now);

        Assert.True(dispatcher.IsConfigured);
        Assert.True(dispatcher.IsPlatformConfigured(PushPlatforms.Apns));
        Assert.False(dispatcher.IsPlatformConfigured(PushPlatforms.Fcm));

        var r1 = await dispatcher.SendWakeAsync("apns-hex-device-token-01");
        Assert.True(r1.Delivered);
        Assert.Single(captured);

        var (req1, body1) = captured[0];
        Assert.Equal(HttpVersion.Version20, req1.Version);
        Assert.Equal("https://api.push.apple.com/3/device/apns-hex-device-token-01", req1.RequestUri!.ToString());
        Assert.Equal("com.amirmatin.GDOTchat", req1.Headers.GetValues("apns-topic").Single());
        Assert.Equal("background", req1.Headers.GetValues("apns-push-type").Single());
        Assert.Equal("5", req1.Headers.GetValues("apns-priority").Single());
        Assert.Equal("bearer", req1.Headers.Authorization!.Scheme);

        // Verify ES256 JWT header, payload, and P-256 signature
        var jwt1 = req1.Headers.Authorization.Parameter!;
        var parts = jwt1.Split('.');
        Assert.Equal(3, parts.Length);

        using var headerDoc = JsonDocument.Parse(Base64UrlDecode(parts[0]));
        Assert.Equal("ES256", headerDoc.RootElement.GetProperty("alg").GetString());
        Assert.Equal("KEY1234567", headerDoc.RootElement.GetProperty("kid").GetString());

        using var payloadDoc = JsonDocument.Parse(Base64UrlDecode(parts[1]));
        Assert.Equal("TEAM123456", payloadDoc.RootElement.GetProperty("iss").GetString());
        Assert.Equal(now.ToUnixTimeSeconds(), payloadDoc.RootElement.GetProperty("iat").GetInt64());

        var sigBytes = Base64UrlDecode(parts[2]);
        Assert.Equal(64, sigBytes.Length);
        var validSig = pubKey.VerifyData(
            Encoding.ASCII.GetBytes($"{parts[0]}.{parts[1]}"),
            sigBytes,
            HashAlgorithmName.SHA256,
            DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        Assert.True(validSig);

        // Verify content-free wake payload (no sender/group/message fields)
        using var wakeDoc = JsonDocument.Parse(body1);
        Assert.Equal(1, wakeDoc.RootElement.GetProperty("aps").GetProperty("content-available").GetInt32());
        Assert.Equal("gdot_wake", wakeDoc.RootElement.GetProperty("type").GetString());
        Assert.Equal(2, wakeDoc.RootElement.EnumerateObject().Count());

        // 30 minutes later: JWT must still be cached (identical string)
        now = now.AddMinutes(30);
        var r2 = await dispatcher.SendProbeAsync("apns-hex-device-token-01", "probe-xyz");
        Assert.True(r2.Delivered);
        Assert.Equal(jwt1, captured[1].Request.Headers.Authorization!.Parameter);

        using var probeDoc = JsonDocument.Parse(captured[1].Body);
        Assert.Equal("gdot_probe", probeDoc.RootElement.GetProperty("type").GetString());
        Assert.Equal("probe-xyz", probeDoc.RootElement.GetProperty("probeId").GetString());

        // 46 minutes after initial issue: JWT must refresh
        now = now.AddMinutes(16);
        var r3 = await dispatcher.SendWakeAsync("apns-hex-device-token-01");
        Assert.True(r3.Delivered);
        var jwt3 = captured[2].Request.Headers.Authorization!.Parameter!;
        Assert.NotEqual(jwt1, jwt3);
    }

    [Fact]
    public async Task ApnsPushDispatcher_UsesSandboxEndpoint_AndMapsHttpErrorsCleanly()
    {
        var (pem, pubKey) = CreateEphemeralP256Key();
        using var _ = pubKey;

        var responses = new Queue<HttpResponseMessage>(new[]
        {
            new HttpResponseMessage(HttpStatusCode.BadRequest)
            {
                Content = new StringContent("{\"reason\":\"BadDeviceToken\"}", Encoding.UTF8, "application/json"),
            },
            new HttpResponseMessage(HttpStatusCode.Gone)
            {
                Content = new StringContent("{\"reason\":\"Unregistered\"}", Encoding.UTF8, "application/json"),
            },
            new HttpResponseMessage(HttpStatusCode.InternalServerError),
        });

        var uris = new List<string>();
        var handler = new RecordingHttpHandler(req =>
        {
            uris.Add(req.RequestUri!.ToString());
            return Task.FromResult(responses.Dequeue());
        });

        using var http = new HttpClient(handler);
        using var dispatcher = new ApnsPushDispatcher(
            new ApnsPushOptions
            {
                Enabled = true,
                KeyPem = pem,
                KeyId = "KEY1234567",
                TeamId = "TEAM123456",
                BundleId = "com.amirmatin.GDOTchat",
                UseSandbox = true,
            },
            NullLogger<ApnsPushDispatcher>.Instance,
            http);

        var r400 = await dispatcher.SendWakeAsync("bad-token");
        Assert.False(r400.Delivered);
        Assert.Equal("apns_BadDeviceToken", r400.Reason);
        Assert.StartsWith("https://api.sandbox.push.apple.com/3/device/", uris[0]);

        var r410 = await dispatcher.SendWakeAsync("stale-token");
        Assert.False(r410.Delivered);
        Assert.Equal("apns_unregistered", r410.Reason);

        var r500 = await dispatcher.SendWakeAsync("server-err-token");
        Assert.False(r500.Delivered);
        Assert.Equal("apns_http_500", r500.Reason);
    }

    [Fact]
    public async Task CompositePushDispatcher_RoutesByPlatform()
    {
        var fcm = new FakePlatformDispatcher(PushPlatforms.Fcm);
        var apns = new FakePlatformDispatcher(PushPlatforms.Apns);
        using var composite = new CompositePushDispatcher(fcm, apns);

        Assert.True(composite.IsConfigured);
        Assert.True(composite.IsPlatformConfigured(PushPlatforms.Fcm));
        Assert.True(composite.IsPlatformConfigured(PushPlatforms.Apns));

        var rFcm = await composite.SendWakeAsync("fcm-tok-1", PushPlatforms.Fcm);
        var rApns = await composite.SendWakeAsync("apns-tok-1", PushPlatforms.Apns);
        var rProbeApns = await composite.SendProbeAsync("apns-tok-2", "p1", PushPlatforms.Apns);

        Assert.True(rFcm.Delivered);
        Assert.True(rApns.Delivered);
        Assert.True(rProbeApns.Delivered);
        Assert.Equal(["fcm-tok-1"], fcm.WakeTokens.ToArray());
        Assert.Equal(["apns-tok-1"], apns.WakeTokens.ToArray());
        Assert.Equal(["apns-tok-2:p1"], apns.ProbeCalls.ToArray());

        // Single-platform composite reports unconfigured for the other platform
        using var apnsOnly = new CompositePushDispatcher(fcm: null, apns: apns);
        Assert.True(apnsOnly.IsConfigured);
        Assert.False(apnsOnly.IsPlatformConfigured(PushPlatforms.Fcm));
        Assert.True(apnsOnly.IsPlatformConfigured(PushPlatforms.Apns));
        var fallback = await apnsOnly.SendWakeAsync("fcm-tok-2", PushPlatforms.Fcm);
        Assert.False(fallback.Delivered);
        Assert.Equal("fcm_not_configured", fallback.Reason);
    }

    [Fact]
    public async Task PushPlatform_PersistsInPostgres_DefaultsToFcm_RejectsInvalid_AndClearsOnLogout()
    {
        var (_, device) = await IdentityApi.RegisterAsync(_factory);
        var auth = await ChallengeKit.LoginAsync(_factory, device);
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", auth.AccessToken);

        // 1. Default platform when omitted is "fcm"
        var rDefault = await client.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "tok-default" });
        Assert.Equal(HttpStatusCode.NoContent, rDefault.StatusCode);

        var store = _factory.Services.GetRequiredService<IPushTokenStore>();
        var reg1 = await store.GetRegistrationAsync(device.Id);
        Assert.NotNull(reg1);
        Assert.Equal("tok-default", reg1!.Token);
        Assert.Equal(PushPlatforms.Fcm, reg1.Platform);

        // 2. Explicit "apns" platform persists in Postgres and returns via batched GetRegistrationsAsync
        var rApns = await client.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "tok-ios-1", platform = "apns" });
        Assert.Equal(HttpStatusCode.NoContent, rApns.StatusCode);

        var batch = await store.GetRegistrationsAsync([device.Id]);
        Assert.True(batch.TryGetValue(device.Id, out var reg2));
        Assert.Equal("tok-ios-1", reg2.Token);
        Assert.Equal(PushPlatforms.Apns, reg2.Platform);

        // 3. Invalid platform is rejected with 400 INVALID_PUSH_PLATFORM
        var rBad = await client.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "tok-bad", platform = "windows_phone" });
        Assert.Equal(HttpStatusCode.BadRequest, rBad.StatusCode);
        var badBody = await rBad.Content.ReadAsStringAsync();
        Assert.Contains("INVALID_PUSH_PLATFORM", badBody);

        // 4. Clearing token clears PushPlatform as well
        var rClear = await client.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "" });
        Assert.Equal(HttpStatusCode.NoContent, rClear.StatusCode);

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == device.Id);
            Assert.Null(row.PushToken);
            Assert.Null(row.PushPlatform);
            Assert.Null(row.PushTokenUpdatedAt);
        }

        // 5. Re-register as apns, then logout -> clears PushPlatform in Postgres
        Assert.Equal(
            HttpStatusCode.NoContent,
            (await client.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "tok-before-logout", platform = "apns" })).StatusCode);

        var logoutResp = await client.PostAsync("/v1/auth/logout", null);
        Assert.Equal(HttpStatusCode.NoContent, logoutResp.StatusCode);

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == device.Id);
            Assert.Null(row.PushToken);
            Assert.Null(row.PushPlatform);
            Assert.Null(row.PushTokenUpdatedAt);
        }
    }

    private sealed class RecordingHttpHandler : HttpMessageHandler
    {
        private readonly Func<HttpRequestMessage, Task<HttpResponseMessage>> _handler;
        public RecordingHttpHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> handler) => _handler = handler;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            _handler(request);
    }

    private sealed class FakePlatformDispatcher : IPushDispatcher
    {
        private readonly string _platform;
        public FakePlatformDispatcher(string platform) => _platform = platform;
        public bool IsConfigured => true;
        public bool IsPlatformConfigured(string platform) => string.Equals(platform, _platform, StringComparison.OrdinalIgnoreCase);
        public ConcurrentBag<string> WakeTokens { get; } = [];
        public ConcurrentBag<string> ProbeCalls { get; } = [];

        public Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default)
        {
            WakeTokens.Add(token);
            return Task.FromResult(new PushDispatchResult(true));
        }

        public Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default)
        {
            ProbeCalls.Add($"{token}:{probeId}");
            return Task.FromResult(new PushDispatchResult(true));
        }
    }
}
