using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.Identity;
using GdotChat.Tests.Identity;

namespace GdotChat.Tests.Integration;

/// <summary>SEC-08: PushController requires an active device and enforces per-device rate limits.</summary>
[Collection("Integration")]
public sealed class PushHardeningTests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    private readonly GdotChatWebApplicationFactory _factory;

    public PushHardeningTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task SEC08_PendingDevice_Gets403DevicePending_OnPushTokenAndProbe()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var t = acct.NextIssuedAt();
        var v2 = acct.SignDsk(
            acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t),
            a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);
        var pendingAuth = await ChallengeKit.LoginAsync(_factory, b);
        using var pendingClient = TestFlows.ClientFor(_factory, pendingAuth);

        var requests = new (string Name, Func<Task<HttpResponseMessage>> Send)[]
        {
            ("Push.SetToken", () => pendingClient.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "pending-tok" })),
            ("Push.ClearToken", () => pendingClient.PutAsJsonAsync("/v1/devices/me/push-token", new { token = (string?)null })),
            ("Push.Probe", () => pendingClient.PostAsync("/v1/push/probe", null)),
        };
        foreach (var (name, send) in requests)
        {
            var res = await send();
            var body = await res.Content.ReadAsStringAsync();
            Assert.True(
                res.StatusCode == HttpStatusCode.Forbidden && body.Contains("DEVICE_PENDING", StringComparison.Ordinal),
                $"Expected 403 DEVICE_PENDING on {name}, got {(int)res.StatusCode}: {body}");
        }
    }

    [Fact]
    public async Task SEC08_PushToken_IsRateLimitedPerDevice()
    {
        using var limited = _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("RateLimits:PushTokenPermitLimit", "2");
            builder.UseSetting("RateLimits:PushTokenWindowSeconds", "3600");
        });
        using var anon = limited.CreateClient();
        var u1 = await anon.RegisterAsync();
        var u2 = await anon.RegisterAsync();
        using var c1 = TestFlows.ClientFor(limited, u1);
        using var c2 = TestFlows.ClientFor(limited, u2);

        Task<HttpResponseMessage> Put(HttpClient c) =>
            c.PutAsJsonAsync("/v1/devices/me/push-token", new { token = (string?)null });

        Assert.Equal(HttpStatusCode.NoContent, (await Put(c1)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await Put(c1)).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await Put(c1)).StatusCode);

        // Another device has its own bucket.
        Assert.Equal(HttpStatusCode.NoContent, (await Put(c2)).StatusCode);
    }

    [Fact]
    public async Task SEC08_PushProbe_IsRateLimitedPerDevice()
    {
        using var limited = _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("RateLimits:PushProbePermitLimit", "2");
            builder.UseSetting("RateLimits:PushProbeWindowSeconds", "3600");
        });
        using var anon = limited.CreateClient();
        var u1 = await anon.RegisterAsync();
        var u2 = await anon.RegisterAsync();
        using var c1 = TestFlows.ClientFor(limited, u1);
        using var c2 = TestFlows.ClientFor(limited, u2);

        Assert.Equal(HttpStatusCode.OK, (await c1.PostAsync("/v1/push/probe", null)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await c1.PostAsync("/v1/push/probe", null)).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c1.PostAsync("/v1/push/probe", null)).StatusCode);

        Assert.Equal(HttpStatusCode.OK, (await c2.PostAsync("/v1/push/probe", null)).StatusCode);
    }
}
