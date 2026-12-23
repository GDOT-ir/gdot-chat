using System.Net;
using GdotChat.Api.Security;
using GdotChat.Application.Options;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Security;

/// <summary>SEC-02 unit tests: HMAC IP partition keys and the forwarded-headers configurator.</summary>
public sealed class IpPartitionKeyHasherAndConfiguratorTests
{
    private static readonly byte[] FixedKey = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();

    [Fact]
    public void Hasher_IsDeterministic_AndNormalizesIPv4MappedIPv6()
    {
        var h = new IpPartitionKeyHasher(FixedKey);
        var a = h.PartitionKey(IPAddress.Parse("203.0.113.10"));
        Assert.Equal(a, h.PartitionKey(IPAddress.Parse("203.0.113.10")));
        Assert.Equal(a, h.PartitionKey(IPAddress.Parse("::ffff:203.0.113.10")));
        Assert.StartsWith(IpPartitionKeyHasher.Prefix, a);
        Assert.Equal(IpPartitionKeyHasher.Prefix.Length + 32, a.Length);
    }

    [Fact]
    public void Hasher_DistinctIps_DistinctKeys_AndNeverLeaksRawIp()
    {
        var h = new IpPartitionKeyHasher(FixedKey);
        var ips = new[] { "203.0.113.10", "203.0.113.11", "198.51.100.7", "2001:db8::1", "127.0.0.1" };
        var keys = ips.Select(ip => h.PartitionKey(IPAddress.Parse(ip))).ToList();
        Assert.Equal(ips.Length, keys.Distinct().Count());
        for (var i = 0; i < ips.Length; i++)
        {
            Assert.DoesNotContain(ips[i], keys[i], StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(ips[i].Replace(".", ""), keys[i], StringComparison.OrdinalIgnoreCase);
        }
        Assert.Equal(IpPartitionKeyHasher.UnknownKey, h.PartitionKey(null));
    }

    [Fact]
    public void Hasher_DefaultInstances_UseEphemeralRandomKeys()
    {
        var ip = IPAddress.Parse("203.0.113.10");
        Assert.NotEqual(new IpPartitionKeyHasher().PartitionKey(ip), new IpPartitionKeyHasher().PartitionKey(ip));
    }

    [Fact]
    public void Hasher_IsThreadSafe()
    {
        var h = new IpPartitionKeyHasher(FixedKey);
        var expected = h.PartitionKey(IPAddress.Parse("198.51.100.1"));
        Parallel.For(0, 2000, _ => Assert.Equal(expected, h.PartitionKey(IPAddress.Parse("198.51.100.1"))));
    }

    [Fact]
    public void Configurator_AppliesValidSettings_AndClearsFrameworkDefaults()
    {
        var target = new ForwardedHeadersOptions();
        ForwardedHeadersConfigurator.Configure(target, new ReverseProxyOptions
        {
            ForwardLimit = 2,
            KnownProxies = ["10.1.2.3", "2001:db8::5"],
            KnownNetworks = ["172.16.0.0/12", "fd00::/8"],
            ForwardedForHeaderName = "CF-Connecting-IP",
            RequireHeaderSymmetry = true,
        });
        Assert.Equal(ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto, target.ForwardedHeaders);
        Assert.Equal(2, target.ForwardLimit);
        Assert.Equal("CF-Connecting-IP", target.ForwardedForHeaderName);
        Assert.Equal("X-Forwarded-Proto", target.ForwardedProtoHeaderName);
        Assert.True(target.RequireHeaderSymmetry);
        Assert.Contains(IPAddress.Parse("10.1.2.3"), target.KnownProxies);
        Assert.Contains(IPAddress.Parse("::ffff:10.1.2.3"), target.KnownProxies);
        Assert.Contains(IPAddress.Parse("2001:db8::5"), target.KnownProxies);
        Assert.DoesNotContain(IPAddress.Loopback, target.KnownProxies); // defaults cleared
        Assert.Equal(2, target.KnownIPNetworks.Count);
        Assert.Contains(target.KnownIPNetworks, n => n.BaseAddress.Equals(IPAddress.Parse("172.16.0.0")) && n.PrefixLength == 12);
    }

    [Fact]
    public void Configurator_Disabled_ForwardsNothing()
    {
        var target = new ForwardedHeadersOptions();
        ForwardedHeadersConfigurator.Configure(target, new ReverseProxyOptions { Enabled = false });
        Assert.Equal(ForwardedHeaders.None, target.ForwardedHeaders);
        Assert.Empty(target.KnownProxies);
    }

    public static TheoryData<string> BadConfigs => new()
    {
        "proxy:not-an-ip", "proxy:1", "proxy:10.1", "proxy:300.1.1.1", "proxy:",
        "net:10.0.0.0", "net:10.0.0.0/", "net:10.0.0.0/33", "net:fd00::/129", "net:10.0.0.0/-1",
        "net:banana/8", "net:10.0.0.0/8/8", "net:10.0.0.0/ 8",
        "limit:0", "limit:11", "limit:-1", "for:", "for:   ", "proto:",
    };

    [Theory]
    [MemberData(nameof(BadConfigs))]
    public void Configurator_FailsFast_OnInvalidSettings(string spec)
    {
        var (kind, value) = (spec[..spec.IndexOf(':')], spec[(spec.IndexOf(':') + 1)..]);
        var o = new ReverseProxyOptions();
        switch (kind)
        {
            case "proxy": o.KnownProxies = [value]; break;
            case "net": o.KnownNetworks = [value]; break;
            case "limit": o.ForwardLimit = int.Parse(value); break;
            case "for": o.ForwardedForHeaderName = value; break;
            case "proto": o.ForwardedProtoHeaderName = value; break;
        }
        var target = new ForwardedHeadersOptions();
        Assert.Throws<InvalidOperationException>(() => ForwardedHeadersConfigurator.Configure(target, o));
    }
}

/// <summary>
/// SEC-02 integration tests on the real Program. TestServer has no TCP peer, so a startup filter
/// (runs before Program's pipeline) sets RemoteIpAddress from X-Test-Peer-Ip to simulate the proxy hop.
/// Each test builds its own host (fresh limiter state) with a tight username-check limit.
/// </summary>
[Collection("Integration")]
public sealed class ForwardedHeadersIntegrationTests
{
    private const string PeerHeader = "X-Test-Peer-Ip";
    private readonly GdotChatWebApplicationFactory _factory;

    public ForwardedHeadersIntegrationTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private sealed class PeerIpStartupFilter : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use((ctx, nxt) =>
            {
                if (IPAddress.TryParse(ctx.Request.Headers[PeerHeader].ToString(), out var ip))
                    ctx.Connection.RemoteIpAddress = ip;
                return nxt(ctx);
            });
            next(app);
        };
    }

    private static void AddPeerFilter(IWebHostBuilder b) =>
        b.ConfigureTestServices(s => s.AddTransient<IStartupFilter, PeerIpStartupFilter>());

    private WebApplicationFactory<Program> Host(params (string Key, string Value)[] settings) =>
        _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("RateLimits:UsernameCheckPermitLimit", "2");
            b.UseSetting("RateLimits:UsernameCheckWindowSeconds", "3600");
            foreach (var (k, v) in settings) b.UseSetting(k, v);
            AddPeerFilter(b);
        });

    private static async Task<HttpStatusCode> CheckAsync(HttpClient c, string peer, params (string, string)[] headers)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, "/v1/accounts/username-available?username=fwd" + Guid.NewGuid().ToString("N")[..8]);
        req.Headers.Add(PeerHeader, peer);
        foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
        using var res = await c.SendAsync(req);
        return res.StatusCode;
    }

    [Fact]
    public async Task TrustedProxy_DistinctForwardedClients_GetSeparateBuckets()
    {
        using var host = Host();
        using var c = host.CreateClient();
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "203.0.113.1")));
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "203.0.113.1")));
        Assert.Equal(HttpStatusCode.TooManyRequests, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "203.0.113.1")));
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "203.0.113.2")));
        // Same client via the IPv4-mapped peer spelling still lands in its exhausted bucket.
        Assert.Equal(HttpStatusCode.TooManyRequests, await CheckAsync(c, "::ffff:127.0.0.1", ("X-Forwarded-For", "203.0.113.1")));
    }

    [Fact]
    public async Task UntrustedPeer_SpoofedForwardedFor_IsIgnored()
    {
        using var host = Host();
        using var c = host.CreateClient();
        var codes = new List<HttpStatusCode>();
        for (var i = 1; i <= 4; i++)
            codes.Add(await CheckAsync(c, "198.18.0.50", ("X-Forwarded-For", $"203.0.113.{i}")));
        Assert.Equal([HttpStatusCode.OK, HttpStatusCode.OK, HttpStatusCode.TooManyRequests, HttpStatusCode.TooManyRequests], codes);
    }

    [Fact]
    public async Task ForwardLimitOne_PreInjectedLeftmostIp_CannotRotateBucket()
    {
        using var host = Host();
        using var c = host.CreateClient();
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "1.1.1.1, 203.0.113.5")));
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "1.1.1.2, 203.0.113.5")));
        Assert.Equal(HttpStatusCode.TooManyRequests, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "1.1.1.3, 203.0.113.5")));
        Assert.Equal(HttpStatusCode.TooManyRequests, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "203.0.113.5")));
    }

    [Fact]
    public async Task ConfiguredCidr_IsTrusted_AndCustomHeaderSeparatesBuckets()
    {
        using var host = Host(
            ("ReverseProxy:ForwardedForHeaderName", "CF-Connecting-IP"),
            ("ReverseProxy:KnownProxies:0", "10.9.9.9"),
            ("ReverseProxy:KnownNetworks:0", "172.16.0.0/12"));
        using var c = host.CreateClient();
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "172.18.0.2", ("CF-Connecting-IP", "203.0.113.7")));
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "172.18.0.3", ("CF-Connecting-IP", "203.0.113.7")));
        Assert.Equal(HttpStatusCode.TooManyRequests, await CheckAsync(c, "172.18.0.2", ("CF-Connecting-IP", "203.0.113.7")));
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "172.18.0.2", ("CF-Connecting-IP", "203.0.113.8")));
        // X-Forwarded-For is no longer the client-IP header, and loopback was replaced by the configured list.
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("CF-Connecting-IP", "203.0.113.9")));
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("CF-Connecting-IP", "203.0.113.10")));
        Assert.Equal(HttpStatusCode.TooManyRequests, await CheckAsync(c, "127.0.0.1", ("CF-Connecting-IP", "203.0.113.11")));
    }

    [Fact]
    public async Task Disabled_IgnoresForwardedHeadersEvenFromLoopback()
    {
        using var host = Host(("ReverseProxy:Enabled", "false"));
        using var c = host.CreateClient();
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "203.0.113.21")));
        Assert.Equal(HttpStatusCode.OK, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "203.0.113.22")));
        Assert.Equal(HttpStatusCode.TooManyRequests, await CheckAsync(c, "127.0.0.1", ("X-Forwarded-For", "203.0.113.23")));
    }

    [Fact]
    public void MalformedProxyConfig_FailsStartup()
    {
        using var host = Host(("ReverseProxy:KnownNetworks:0", "10.0.0.0/99"));
        var ex = Record.Exception(() => host.CreateClient());
        Assert.NotNull(ex);
        var inner = ex;
        while (inner is not InvalidOperationException && inner?.InnerException is not null) inner = inner.InnerException;
        Assert.Contains("KnownNetworks", inner!.Message);
    }

    [Theory]
    [InlineData(null, true)]
    [InlineData("https", false)]
    public async Task Staging_ForwardedProtoHttps_FromTrustedProxy_PreventsRedirectLoop(string? proto, bool expectRedirect)
    {
        using var env = new EnvironmentHostFactory("Staging", _factory.ConnectionString, new Dictionary<string, string?>
        {
            ["Jwt:SigningKey"] = "staging-forwarded-headers-test-key-0123456789",
            ["https_port"] = "443",
        });
        using var host = env.WithWebHostBuilder(AddPeerFilter);
        using var c = host.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        using var req = new HttpRequestMessage(HttpMethod.Get, "/v1/accounts/username-available?username=fwdproto");
        req.Headers.Add(PeerHeader, "127.0.0.1");
        if (proto is not null) req.Headers.Add("X-Forwarded-Proto", proto);
        using var res = await c.SendAsync(req);
        if (expectRedirect)
        {
            Assert.Equal(HttpStatusCode.TemporaryRedirect, res.StatusCode);
            Assert.StartsWith("https://", res.Headers.Location!.ToString());
        }
        else
        {
            Assert.NotEqual(HttpStatusCode.TemporaryRedirect, res.StatusCode);
            Assert.NotEqual(HttpStatusCode.PermanentRedirect, res.StatusCode);
        }
    }

    [Fact]
    public async Task Staging_ForwardedProto_FromUntrustedPeer_IsIgnored()
    {
        using var env = new EnvironmentHostFactory("Staging", _factory.ConnectionString, new Dictionary<string, string?>
        {
            ["Jwt:SigningKey"] = "staging-forwarded-headers-test-key-0123456789",
            ["https_port"] = "443",
        });
        using var host = env.WithWebHostBuilder(AddPeerFilter);
        using var c = host.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        using var req = new HttpRequestMessage(HttpMethod.Get, "/v1/accounts/username-available?username=fwdproto");
        req.Headers.Add(PeerHeader, "198.18.0.77");
        req.Headers.Add("X-Forwarded-Proto", "https");
        using var res = await c.SendAsync(req);
        Assert.Equal(HttpStatusCode.TemporaryRedirect, res.StatusCode);
    }
}
