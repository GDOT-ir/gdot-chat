using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-42 / SEC-48: PostgreSQL integration tests verifying:
///  - all 12 new named rate-limit policies return 429 + Retry-After past their limit,
///  - partition isolation between callers (device A exhausting its bucket does not affect device B),
///  - realistic bursts (ack catch-up and pending polling) succeed under production defaults,
///  - GlobalLimiter safety net enforces limits, exempts /health, /ready, /metrics and /v1/s2s/*,
///    and partitions anonymous callers by privacy-hashed IP,
///  - zero/negative config values clamp to >= 1 instead of throwing or disabling rate limiting.
/// </summary>
[Collection("Integration")]
public sealed class RateLimitsSec42Sec48Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public RateLimitsSec42Sec48Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private WebApplicationFactory<Program> WithLimits(params (string Key, string Value)[] limits) =>
        _factory.WithWebHostBuilder(b =>
        {
            foreach (var (k, v) in limits) b.UseSetting(k, v);
        });

    private static void AssertTooManyRequestsWithRetryAfter(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.TooManyRequests, response.StatusCode);
        Assert.True(
            response.Headers.TryGetValues("Retry-After", out var values),
            "429 response must include a Retry-After header.");
        var raw = Assert.Single(values);
        Assert.True(
            int.TryParse(raw, out var seconds) && seconds >= 1,
            $"Retry-After must be a positive integer number of seconds, got '{raw}'.");
    }

    private static Task<HttpResponseMessage> CallEndpointAsync(HttpClient client, string method, string path)
    {
        return method switch
        {
            "GET" => client.GetAsync(path),
            "DELETE" => client.DeleteAsync(path),
            "POST" => client.PostAsJsonAsync(path, new { }),
            "PUT" => client.PutAsJsonAsync(path, new { }),
            _ => throw new ArgumentOutOfRangeException(nameof(method), method, null),
        };
    }

    public static TheoryData<string, string, string, string, string> NamedPolicyCases => new()
    {
        // policyKey, windowKey, method, path, description
        { "RateLimits:MessageAckPermitLimit", "RateLimits:MessageAckWindowSeconds", "POST", $"/v1/messages/{Guid.NewGuid()}/ack", "message-ack" },
        { "RateLimits:MessagesPendingPermitLimit", "RateLimits:MessagesPendingWindowSeconds", "GET", "/v1/messages/pending", "messages-pending" },
        { "RateLimits:AttachmentLifecyclePermitLimit", "RateLimits:AttachmentLifecycleWindowSeconds", "GET", $"/v1/attachments/{Guid.NewGuid()}", "attachment-lifecycle (status)" },
        { "RateLimits:AttachmentLifecyclePermitLimit", "RateLimits:AttachmentLifecycleWindowSeconds", "POST", $"/v1/attachments/{Guid.NewGuid()}/complete", "attachment-lifecycle (complete)" },
        { "RateLimits:AttachmentLifecyclePermitLimit", "RateLimits:AttachmentLifecycleWindowSeconds", "POST", $"/v1/attachments/{Guid.NewGuid()}/download-complete", "attachment-lifecycle (download-complete)" },
        { "RateLimits:AttachmentLifecyclePermitLimit", "RateLimits:AttachmentLifecycleWindowSeconds", "DELETE", $"/v1/attachments/{Guid.NewGuid()}", "attachment-lifecycle (delete)" },
        { "RateLimits:HistoryBlobLifecyclePermitLimit", "RateLimits:HistoryBlobLifecycleWindowSeconds", "POST", $"/v1/history-blobs/{Guid.NewGuid()}/complete", "history-blob-lifecycle (complete)" },
        { "RateLimits:HistoryBlobLifecyclePermitLimit", "RateLimits:HistoryBlobLifecycleWindowSeconds", "POST", $"/v1/history-blobs/{Guid.NewGuid()}/download-complete", "history-blob-lifecycle (download-complete)" },
        { "RateLimits:HistoryBlobLifecyclePermitLimit", "RateLimits:HistoryBlobLifecycleWindowSeconds", "DELETE", $"/v1/history-blobs/{Guid.NewGuid()}", "history-blob-lifecycle (delete)" },
        { "RateLimits:LinkSessionApprovePermitLimit", "RateLimits:LinkSessionApproveWindowSeconds", "POST", $"/v1/link-sessions/{Guid.NewGuid()}/approve", "link-session-approve (approve)" },
        { "RateLimits:LinkSessionApprovePermitLimit", "RateLimits:LinkSessionApproveWindowSeconds", "POST", $"/v1/link-sessions/{Guid.NewGuid()}/cosign-draft", "link-session-approve (cosign-draft)" },
        { "RateLimits:LinkSessionApprovePermitLimit", "RateLimits:LinkSessionApproveWindowSeconds", "POST", $"/v1/link-sessions/{Guid.NewGuid()}/cosign", "link-session-approve (cosign)" },
        { "RateLimits:LinkSessionReadPermitLimit", "RateLimits:LinkSessionReadWindowSeconds", "GET", $"/v1/link-sessions/{Guid.NewGuid()}", "link-session-read (get)" },
        { "RateLimits:LinkSessionReadPermitLimit", "RateLimits:LinkSessionReadWindowSeconds", "GET", "/v1/link-sessions/cosign-requests", "link-session-read (cosign-requests)" },
        { "RateLimits:AuthSessionPermitLimit", "RateLimits:AuthSessionWindowSeconds", "POST", "/v1/auth/notify-token", "auth-session (notify-token)" },
        { "RateLimits:DeliveryAccessUpdatePermitLimit", "RateLimits:DeliveryAccessUpdateWindowSeconds", "PUT", "/v1/devices/me/delivery-access", "delivery-access-update" },
        { "RateLimits:GroupReadPermitLimit", "RateLimits:GroupReadWindowSeconds", "GET", $"/v1/groups/{Guid.NewGuid()}/members", "group-read (members)" },
        { "RateLimits:GroupReadPermitLimit", "RateLimits:GroupReadWindowSeconds", "GET", $"/v1/groups/{Guid.NewGuid()}/membership", "group-read (ops)" },
        { "RateLimits:AccountReadPermitLimit", "RateLimits:AccountReadWindowSeconds", "GET", $"/v1/accounts/{Guid.NewGuid()}/device-lists", "account-read" },
        { "RateLimits:KtReadPermitLimit", "RateLimits:KtReadWindowSeconds", "GET", "/v1/kt/head", "kt-read (head)" },
        { "RateLimits:KtReadPermitLimit", "RateLimits:KtReadWindowSeconds", "GET", "/v1/kt/checkpoint", "kt-read (checkpoint)" },
        { "RateLimits:KtReadPermitLimit", "RateLimits:KtReadWindowSeconds", "GET", $"/v1/kt/inclusion?userId={Guid.NewGuid()}&version=1", "kt-read (inclusion)" },
        { "RateLimits:KtReadPermitLimit", "RateLimits:KtReadWindowSeconds", "GET", "/v1/kt/consistency?from=1&to=1", "kt-read (consistency)" },
        { "RateLimits:ProfileReadPermitLimit", "RateLimits:ProfileReadWindowSeconds", "GET", $"/v1/users/{Guid.NewGuid()}", "profile-read (profile)" },
        { "RateLimits:ProfileReadPermitLimit", "RateLimits:ProfileReadWindowSeconds", "GET", $"/v1/users/{Guid.NewGuid()}/sealed-capabilities", "profile-read (sealed-capabilities)" },
    };

    [Theory]
    [MemberData(nameof(NamedPolicyCases))]
    public async Task AllSec42Sec48Endpoints_Return429WithRetryAfter_AndIsolateCallers(
        string limitKey,
        string windowKey,
        string method,
        string path,
        string label)
    {
        using var host = WithLimits((limitKey, "2"), (windowKey, "60"));
        using var anon = host.CreateClient();
        var alice = await anon.RegisterAsync();
        var bob = await anon.RegisterAsync();
        using var a = TestFlows.ClientFor(host, alice);
        using var b = TestFlows.ClientFor(host, bob);

        // First 2 requests from Alice pass the limiter (even if controller returns 400/404).
        for (var i = 0; i < 2; i++)
        {
            using var res = await CallEndpointAsync(a, method, path);
            Assert.NotEqual(HttpStatusCode.TooManyRequests, res.StatusCode);
        }

        // 3rd request from Alice is rate-limited with Retry-After.
        using (var blocked = await CallEndpointAsync(a, method, path))
        {
            AssertTooManyRequestsWithRetryAfter(blocked);
        }

        // Bob has a separate bucket and is not throttled by Alice ({label}).
        using var bobRes = await CallEndpointAsync(b, method, path);
        Assert.True(
            bobRes.StatusCode != HttpStatusCode.TooManyRequests,
            $"Expected Bob not to be throttled on {label}, got 429.");
    }

    [Fact]
    public async Task AuthSession_LogoutThenNotifyToken_SharePerDeviceBucket()
    {
        using var host = WithLimits(
            ("RateLimits:AuthSessionPermitLimit", "2"),
            ("RateLimits:AuthSessionWindowSeconds", "60"));
        using var anon = host.CreateClient();
        var alice = await anon.RegisterAsync();
        using var a = TestFlows.ClientFor(host, alice);

        using var first = await a.PostAsJsonAsync("/v1/auth/notify-token", new { });
        Assert.NotEqual(HttpStatusCode.TooManyRequests, first.StatusCode);
        using var second = await a.PostAsJsonAsync("/v1/auth/notify-token", new { });
        Assert.NotEqual(HttpStatusCode.TooManyRequests, second.StatusCode);
        using var third = await a.PostAsJsonAsync("/v1/auth/logout", new { });
        AssertTooManyRequestsWithRetryAfter(third);

        // Bob's device has a separate auth-session bucket and can still log out cleanly.
        var bob = await anon.RegisterAsync();
        using var b = TestFlows.ClientFor(host, bob);
        using var bobLogout = await b.PostAsJsonAsync("/v1/auth/logout", new { });
        Assert.NotEqual(HttpStatusCode.TooManyRequests, bobLogout.StatusCode);
    }

    [Fact]
    public async Task DefaultLimits_AllowRealisticAckBurst_AndPendingPolling()
    {
        var defaults = new RateLimitOptions();
        using var host = WithLimits(
            ("RateLimits:GlobalPermitLimit", defaults.GlobalPermitLimit.ToString()),
            ("RateLimits:GlobalWindowSeconds", defaults.GlobalWindowSeconds.ToString()),
            ("RateLimits:MessageAckPermitLimit", defaults.MessageAckPermitLimit.ToString()),
            ("RateLimits:MessageAckWindowSeconds", defaults.MessageAckWindowSeconds.ToString()),
            ("RateLimits:MessagesPendingPermitLimit", defaults.MessagesPendingPermitLimit.ToString()),
            ("RateLimits:MessagesPendingWindowSeconds", defaults.MessagesPendingWindowSeconds.ToString()));
        using var anon = host.CreateClient();
        var alice = await anon.RegisterAsync();
        using var a = TestFlows.ClientFor(host, alice);

        // Simulate catching up 100 envelopes (client acks each envelope individually).
        for (var i = 0; i < 100; i++)
        {
            using var ackRes = await a.PostAsJsonAsync($"/v1/messages/{Guid.NewGuid()}/ack", new { });
            Assert.NotEqual(HttpStatusCode.TooManyRequests, ackRes.StatusCode);
        }

        // Simulate heavy reconnect + steady polling burst (20 pending fetches).
        for (var i = 0; i < 20; i++)
        {
            using var pendingRes = await a.GetAsync("/v1/messages/pending");
            Assert.Equal(HttpStatusCode.OK, pendingRes.StatusCode);
        }
    }

    [Fact]
    public async Task GlobalLimiter_EnforcesLimitWithRetryAfter_AndExemptsOpsAndS2S()
    {
        // Keep named policy high so only GlobalLimiter can trigger 429.
        // Limit is 6 so anonymous RegisterAsync (register + challenge + verify) completes cleanly;
        // Alice's authenticated device gets its own separate 6-request global bucket.
        using var host = WithLimits(
            ("RateLimits:GlobalPermitLimit", "6"),
            ("RateLimits:GlobalWindowSeconds", "60"),
            ("RateLimits:UsersSearchPermitLimit", "1000"),
            ("RateLimits:KtPublicPermitLimit", "1000"));
        using var anon = host.CreateClient();
        var alice = await anon.RegisterAsync();
        using var a = TestFlows.ClientFor(host, alice);

        for (var i = 0; i < 6; i++)
        {
            using var ok = await a.GetAsync($"/v1/users/search?q=u{i}");
            Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        }
        using (var blocked = await a.GetAsync("/v1/users/search?q=over"))
            AssertTooManyRequestsWithRetryAfter(blocked);

        // Internal ops endpoints are exempted even well past the anonymous IP budget.
        using var anon2 = host.CreateClient();
        for (var i = 0; i < 10; i++)
        {
            using var h = await anon2.GetAsync("/health");
            Assert.Equal(HttpStatusCode.OK, h.StatusCode);
        }

        // /v1/s2s/* is exempted from GlobalLimiter (S2SAuthFilter enforces per-peer limits instead).
        for (var i = 0; i < 10; i++)
        {
            using var s2s = await anon2.GetAsync("/v1/s2s/users/alice");
            Assert.NotEqual(HttpStatusCode.TooManyRequests, s2s.StatusCode);
        }
    }

    [Fact]
    public void GlobalLimiter_UnitCheck_CatchesUnannotatedPath_AndIsolatesHashedIpAndDevices()
    {
        using var host = WithLimits(
            ("RateLimits:GlobalPermitLimit", "2"),
            ("RateLimits:GlobalWindowSeconds", "60"));
        var limiter = host.Services.GetRequiredService<IOptions<RateLimiterOptions>>().Value.GlobalLimiter;
        Assert.NotNull(limiter);

        HttpContext MakeContext(string path, string ip, string? userId = null, string? deviceId = null)
        {
            var ctx = new DefaultHttpContext
            {
                RequestServices = host.Services,
            };
            ctx.Request.Path = path;
            ctx.Connection.RemoteIpAddress = IPAddress.Parse(ip);
            if (userId is not null)
            {
                var claims = new List<Claim> { new(ClaimTypes.NameIdentifier, userId) };
                if (deviceId is not null) claims.Add(new("device_id", deviceId));
                ctx.User = new ClaimsPrincipal(new ClaimsIdentity(claims, "Test"));
            }
            return ctx;
        }

        // Anonymous IP 203.0.113.10 hits limit after 2 permits on an unannotated path.
        var ip1 = MakeContext("/v1/unannotated-synthetic", "203.0.113.10");
        Assert.True(limiter!.AttemptAcquire(ip1).IsAcquired);
        Assert.True(limiter.AttemptAcquire(ip1).IsAcquired);
        Assert.False(limiter.AttemptAcquire(ip1).IsAcquired);

        // Different anonymous IP is isolated.
        var ip2 = MakeContext("/v1/unannotated-synthetic", "203.0.113.20");
        Assert.True(limiter.AttemptAcquire(ip2).IsAcquired);

        // Authenticated device sharing the same IP gets its own partition.
        var authedDev1 = MakeContext("/v1/unannotated-synthetic", "203.0.113.10", userId: "u1", deviceId: "d1");
        var authedDev2 = MakeContext("/v1/unannotated-synthetic", "203.0.113.10", userId: "u1", deviceId: "d2");
        Assert.True(limiter.AttemptAcquire(authedDev1).IsAcquired);
        Assert.True(limiter.AttemptAcquire(authedDev1).IsAcquired);
        Assert.False(limiter.AttemptAcquire(authedDev1).IsAcquired);
        Assert.True(limiter.AttemptAcquire(authedDev2).IsAcquired);

        // Exempt paths never consume permits or get blocked.
        foreach (var exemptPath in new[] { "/health", "/ready", "/metrics", "/v1/s2s/deliver" })
        {
            var exempt = MakeContext(exemptPath, "203.0.113.10");
            for (var i = 0; i < 10; i++)
                Assert.True(limiter.AttemptAcquire(exempt).IsAcquired, $"Expected {exemptPath} to be exempt.");
        }
    }

    [Fact]
    public async Task MinimumClamps_ZeroPermitAndWindow_ClampToOneInsteadOfDisablingOrThrowing()
    {
        using var host = WithLimits(
            ("RateLimits:MessageAckPermitLimit", "0"),
            ("RateLimits:MessageAckWindowSeconds", "0"));
        using var anon = host.CreateClient();
        var alice = await anon.RegisterAsync();
        using var a = TestFlows.ClientFor(host, alice);

        using var first = await a.PostAsJsonAsync($"/v1/messages/{Guid.NewGuid()}/ack", new { });
        Assert.NotEqual(HttpStatusCode.TooManyRequests, first.StatusCode);

        using var second = await a.PostAsJsonAsync($"/v1/messages/{Guid.NewGuid()}/ack", new { });
        AssertTooManyRequestsWithRetryAfter(second);
    }
}
