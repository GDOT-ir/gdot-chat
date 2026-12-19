using System.Net;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-05 integration tests on the real Program: security response headers on success and error
/// responses, HSTS only over HTTPS outside Development/Testing, config overrides, and Swagger CSP in Dev.
/// Each test builds its own host so config and limiter state are isolated.
/// </summary>
[Collection("Integration")]
public sealed class SecurityHeadersTests
{
    private const string PeerHeader = "X-Test-Peer-Ip";
    private const string RealHost = "api.gdot.example";
    private const string DefaultCsp = "default-src 'none'; frame-ancestors 'none'";
    private readonly GdotChatWebApplicationFactory _factory;

    public SecurityHeadersTests(GdotChatWebApplicationFactory factory) => _factory = factory;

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

    private WebApplicationFactory<Program> TestingHost(params (string Key, string Value)[] settings) =>
        _factory.WithWebHostBuilder(b =>
        {
            foreach (var (k, v) in settings) b.UseSetting(k, v);
        });

    private EnvironmentHostFactory EnvHost(string environment, params (string Key, string Value)[] settings)
    {
        var dict = new Dictionary<string, string?>
        {
            ["Jwt:SigningKey"] = "sec05-security-headers-test-key-0123456789abcdef",
            ["https_port"] = "443",
        };
        foreach (var (k, v) in settings) dict[k] = v;
        return new EnvironmentHostFactory(environment, _factory.ConnectionString, dict);
    }

    private static string? One(HttpResponseMessage res, string name) =>
        res.Headers.TryGetValues(name, out var v) ? string.Join(",", v)
        : res.Content.Headers.TryGetValues(name, out var c) ? string.Join(",", c) : null;

    private static void AssertDefaultHeaders(HttpResponseMessage res)
    {
        Assert.Equal("nosniff", One(res, "X-Content-Type-Options"));
        Assert.Equal("DENY", One(res, "X-Frame-Options"));
        Assert.Equal("no-referrer", One(res, "Referrer-Policy"));
        Assert.Equal("camera=(), microphone=(), geolocation=(), payment=(), usb=()", One(res, "Permissions-Policy"));
        Assert.Equal("same-site", One(res, "Cross-Origin-Resource-Policy"));
        Assert.Equal(DefaultCsp, One(res, "Content-Security-Policy"));
        Assert.Null(One(res, "Strict-Transport-Security"));
    }

    private static string Name() => "sec" + Guid.NewGuid().ToString("N")[..10];

    [Fact]
    public async Task Ok_Response_HasAllSecurityHeaders()
    {
        using var host = TestingHost();
        using var c = host.CreateClient();
        using var res = await c.GetAsync($"/v1/accounts/username-available?username={Name()}");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        AssertDefaultHeaders(res);
    }

    [Fact]
    public async Task Unauthorized_Response_HasAllSecurityHeaders()
    {
        using var host = TestingHost();
        using var c = host.CreateClient();
        using var res = await c.GetAsync("/v1/groups");
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
        AssertDefaultHeaders(res);
    }

    [Fact]
    public async Task NotFound_Response_HasAllSecurityHeaders()
    {
        using var host = TestingHost();
        using var c = host.CreateClient();
        using var res = await c.GetAsync($"/v1/no-such-route-{Guid.NewGuid():N}");
        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        AssertDefaultHeaders(res);
    }

    [Fact]
    public async Task TooManyRequests_Response_HasAllSecurityHeaders()
    {
        using var host = TestingHost(("RateLimits:UsernameCheckPermitLimit", "1"), ("RateLimits:UsernameCheckWindowSeconds", "3600"));
        using var c = host.CreateClient();
        using var first = await c.GetAsync($"/v1/accounts/username-available?username={Name()}");
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        using var res = await c.GetAsync($"/v1/accounts/username-available?username={Name()}");
        Assert.Equal(HttpStatusCode.TooManyRequests, res.StatusCode);
        AssertDefaultHeaders(res);
    }

    private static async Task<HttpResponseMessage> SendViaProxyAsync(HttpClient c, string? proto, string peer = "127.0.0.1", string host = RealHost)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, $"/v1/accounts/username-available?username={Name()}");
        req.Headers.Host = host;
        req.Headers.Add(PeerHeader, peer);
        if (proto is not null) req.Headers.Add("X-Forwarded-Proto", proto);
        return await c.SendAsync(req);
    }

    [Fact]
    public async Task Staging_HttpsFromTrustedProxy_EmitsDefaultHsts()
    {
        using var env = EnvHost("Staging");
        using var host = env.WithWebHostBuilder(AddPeerFilter);
        using var c = host.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        using var res = await SendViaProxyAsync(c, "https");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("max-age=31536000; includeSubDomains", One(res, "Strict-Transport-Security"));
        Assert.Equal("nosniff", One(res, "X-Content-Type-Options"));
    }

    [Fact]
    public async Task Staging_NoHsts_OnPlainHttp_UntrustedPeer_OrLocalhost()
    {
        using var env = EnvHost("Staging");
        using var host = env.WithWebHostBuilder(AddPeerFilter);
        using var c = host.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        using var plain = await SendViaProxyAsync(c, null);
        Assert.Equal(HttpStatusCode.TemporaryRedirect, plain.StatusCode);
        Assert.Null(One(plain, "Strict-Transport-Security"));
        Assert.Equal("nosniff", One(plain, "X-Content-Type-Options"));
        using var spoofed = await SendViaProxyAsync(c, "https", peer: "198.18.0.9");
        Assert.Null(One(spoofed, "Strict-Transport-Security"));
        // ASP.NET Core's HstsOptions.ExcludedHosts skips localhost by default.
        using var local = await SendViaProxyAsync(c, "https", host: "localhost");
        Assert.Null(One(local, "Strict-Transport-Security"));
    }

    [Fact]
    public async Task Staging_EnableHstsFalse_OrDisabled_EmitsNoHsts()
    {
        foreach (var setting in new[] { ("SecurityHeaders:EnableHsts", "false"), ("SecurityHeaders:Enabled", "false") })
        {
            using var env = EnvHost("Staging", setting);
            using var host = env.WithWebHostBuilder(AddPeerFilter);
            using var c = host.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
            using var res = await SendViaProxyAsync(c, "https");
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            Assert.Null(One(res, "Strict-Transport-Security"));
        }
    }

    [Fact]
    public async Task Testing_HttpsFromTrustedProxy_EmitsNoHsts()
    {
        using var host = _factory.WithWebHostBuilder(AddPeerFilter);
        using var c = host.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        using var res = await SendViaProxyAsync(c, "https");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Null(One(res, "Strict-Transport-Security"));
        Assert.Equal("nosniff", One(res, "X-Content-Type-Options"));
    }

    [Fact]
    public async Task Staging_CustomHstsAndCsp_AreApplied()
    {
        using var env = EnvHost("Staging",
            ("SecurityHeaders:HstsMaxAgeDays", "30"),
            ("SecurityHeaders:HstsPreload", "true"),
            ("SecurityHeaders:HstsIncludeSubDomains", "true"),
            ("SecurityHeaders:ContentSecurityPolicy", "default-src 'self'"),
            ("SecurityHeaders:ReferrerPolicy", "same-origin"),
            ("SecurityHeaders:PermissionsPolicy", " "));
        using var host = env.WithWebHostBuilder(AddPeerFilter);
        using var c = host.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        using var res = await SendViaProxyAsync(c, "https");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("max-age=2592000; includeSubDomains; preload", One(res, "Strict-Transport-Security"));
        Assert.Equal("default-src 'self'", One(res, "Content-Security-Policy"));
        Assert.Equal("same-origin", One(res, "Referrer-Policy"));
        Assert.Null(One(res, "Permissions-Policy"));
        Assert.Equal("nosniff", One(res, "X-Content-Type-Options"));
    }

    [Fact]
    public async Task Staging_NonPositiveMaxAge_IsClampedToOneDay()
    {
        using var env = EnvHost("Staging", ("SecurityHeaders:HstsMaxAgeDays", "0"), ("SecurityHeaders:HstsIncludeSubDomains", "false"));
        using var host = env.WithWebHostBuilder(AddPeerFilter);
        using var c = host.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        using var res = await SendViaProxyAsync(c, "https");
        Assert.Equal("max-age=86400", One(res, "Strict-Transport-Security"));
    }

    [Fact]
    public async Task Disabled_EmitsNoSecurityHeaders()
    {
        using var host = TestingHost(("SecurityHeaders:Enabled", "false"));
        using var c = host.CreateClient();
        using var res = await c.GetAsync("/v1/groups");
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
        foreach (var h in new[] { "X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Permissions-Policy", "Cross-Origin-Resource-Policy", "Content-Security-Policy" })
            Assert.Null(One(res, h));
    }

    [Fact]
    public async Task Development_Swagger_SkipsCsp_ButKeepsOtherHeaders_AndApiKeepsCsp()
    {
        using var env = EnvHost("Development");
        using var c = env.CreateClient();
        using var swagger = await c.GetAsync("/swagger/index.html");
        Assert.Equal(HttpStatusCode.OK, swagger.StatusCode);
        Assert.Null(One(swagger, "Content-Security-Policy"));
        Assert.Equal("nosniff", One(swagger, "X-Content-Type-Options"));
        Assert.Equal("DENY", One(swagger, "X-Frame-Options"));
        using var api = await c.GetAsync("/v1/groups");
        Assert.Equal(DefaultCsp, One(api, "Content-Security-Policy"));
        Assert.Null(One(api, "Strict-Transport-Security"));
    }
}
