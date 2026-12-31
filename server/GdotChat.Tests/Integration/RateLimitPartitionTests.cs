using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace GdotChat.Tests.Integration;

/// <summary>
/// BUG-02 API tests: the limiter runs after authentication, so per-user / per-device policies give
/// every caller its own bucket; anonymous auth endpoints stay per IP. Each test gets a fresh host
/// (fresh limiter state) with tiny limits, and its own users.
/// </summary>
[Collection("Integration")]
public sealed class RateLimitPartitionTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public RateLimitPartitionTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private WebApplicationFactory<Program> Tight(params (string Key, string Value)[] limits) =>
        _factory.WithWebHostBuilder(b =>
        {
            foreach (var (k, v) in limits) b.UseSetting(k, v);
        });

    private static async Task<List<HttpStatusCode>> RepeatAsync(int n, Func<Task<HttpResponseMessage>> call)
    {
        var codes = new List<HttpStatusCode>();
        for (var i = 0; i < n; i++)
        {
            using var r = await call();
            codes.Add(r.StatusCode);
        }
        return codes;
    }

    [Fact]
    public async Task UsersSearch_EachUserHasOwnBucket()
    {
        using var host = Tight(("RateLimits:UsersSearchPermitLimit", "3"));
        using var anon = host.CreateClient();
        var alice = await anon.RegisterAsync();
        var bob = await anon.RegisterAsync();
        using var a = TestFlows.ClientFor(host, alice);
        using var b = TestFlows.ClientFor(host, bob);

        var aliceCodes = await RepeatAsync(4, () => a.GetAsync("/v1/users/search?q=user"));
        Assert.All(aliceCodes.Take(3), c => Assert.Equal(HttpStatusCode.OK, c));
        Assert.Equal(HttpStatusCode.TooManyRequests, aliceCodes[3]);

        // Alice is exhausted; Bob is not affected at all.
        var bobCodes = await RepeatAsync(3, () => b.GetAsync("/v1/users/search?q=user"));
        Assert.All(bobCodes, c => Assert.Equal(HttpStatusCode.OK, c));
    }

    [Fact]
    public async Task MessagesSend_EachDeviceOfSameUserHasOwnBucket()
    {
        using var host = Tight(("RateLimits:MessagesSendPermitLimit", "2"));
        using var anon = host.CreateClient();
        var alice1 = await anon.RegisterAsync();
        var alice2 = await TestFlows.LinkSecondDeviceAsync(host, alice1);
        var bob = await anon.RegisterAsync();
        using var d1 = TestFlows.ClientFor(host, alice1);
        using var d2 = TestFlows.ClientFor(host, alice2);

        var first = await RepeatAsync(3, () => TestFlows.SendOpaqueAsync(d1, bob));
        Assert.All(first.Take(2), c => Assert.NotEqual(HttpStatusCode.TooManyRequests, c));
        Assert.Equal(HttpStatusCode.TooManyRequests, first[2]);

        var second = await RepeatAsync(2, () => TestFlows.SendOpaqueAsync(d2, bob));
        Assert.All(second, c => Assert.True(c is HttpStatusCode.OK or HttpStatusCode.Created, c.ToString()));
    }

    [Fact]
    public async Task MessagesSend_OneUserCannotExhaustAnother()
    {
        using var host = Tight(("RateLimits:MessagesSendPermitLimit", "2"));
        using var anon = host.CreateClient();
        var noisy = await anon.RegisterAsync();
        var quiet = await anon.RegisterAsync();
        var target = await anon.RegisterAsync();
        using var n = TestFlows.ClientFor(host, noisy);
        using var q = TestFlows.ClientFor(host, quiet);

        var flood = await RepeatAsync(10, () => TestFlows.SendOpaqueAsync(n, target));
        Assert.Equal(8, flood.Count(c => c == HttpStatusCode.TooManyRequests));

        using var ok = await TestFlows.SendOpaqueAsync(q, target);
        Assert.True(ok.IsSuccessStatusCode, ok.StatusCode.ToString());
    }

    [Fact]
    public async Task AttachmentsCreate_PerDevice()
    {
        using var host = Tight(("Attachments:CreatePermitLimit", "1"));
        using var anon = host.CreateClient();
        var alice1 = await anon.RegisterAsync();
        var alice2 = await TestFlows.LinkSecondDeviceAsync(host, alice1);
        var bob = await anon.RegisterAsync();
        using var d1 = TestFlows.ClientFor(host, alice1);
        using var d2 = TestFlows.ClientFor(host, alice2);
        using var b = TestFlows.ClientFor(host, bob);

        d1.DefaultRequestHeaders.TryAddWithoutValidation("X-Gdot-Download-Token-Hash", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        d2.DefaultRequestHeaders.TryAddWithoutValidation("X-Gdot-Download-Token-Hash", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        b.DefaultRequestHeaders.TryAddWithoutValidation("X-Gdot-Download-Token-Hash", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        CreateAttachmentRequest To(AuthResultDto r) => new(r.UserId, 1024);
        Assert.True((await d1.PostAsJsonAsync("/v1/attachments", To(bob))).IsSuccessStatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await d1.PostAsJsonAsync("/v1/attachments", To(bob))).StatusCode);
        Assert.True((await d2.PostAsJsonAsync("/v1/attachments", To(bob))).IsSuccessStatusCode);
        Assert.True((await b.PostAsJsonAsync("/v1/attachments", To(alice1))).IsSuccessStatusCode);
    }

    [Fact]
    public async Task AnonymousLogin_IsStillPartitionedByIp()
    {
        using var host = Tight(("RateLimits:AuthLoginPermitLimit", "2"));
        using var anon = host.CreateClient();
        // Different devices, same client IP → same bucket (guessing across accounts is limited).
        var codes = await RepeatAsync(3, () => anon.PostAsJsonAsync(
            "/v1/auth/verify",
            new VerifyChallengeRequest(Guid.NewGuid(), Guid.NewGuid(), Convert.ToBase64String(new byte[32]), "", "")));
        Assert.All(codes.Take(2), c => Assert.Equal(HttpStatusCode.Unauthorized, c));
        Assert.Equal(HttpStatusCode.TooManyRequests, codes[2]);
    }

    [Fact]
    public async Task AuthenticatedLimiter_DoesNotTouchAnonymousIpBucket()
    {
        // An authenticated user hammering search must not use up the IP bucket of anonymous auth.
        using var host = Tight(("RateLimits:UsersSearchPermitLimit", "1"), ("RateLimits:AuthRegisterPermitLimit", "3"));
        using var anon = host.CreateClient();
        var alice = await anon.RegisterAsync();
        using var a = TestFlows.ClientFor(host, alice);
        await RepeatAsync(5, () => a.GetAsync("/v1/users/search?q=x"));
        var more = await anon.RegisterAsync();
        Assert.NotEqual(alice.UserId, more.UserId);
    }
}
