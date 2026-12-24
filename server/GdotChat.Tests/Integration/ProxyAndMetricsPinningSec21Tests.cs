using System.Net;
using System.Text.RegularExpressions;
using GdotChat.Api.Observability;
using GdotChat.Api.Security;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-21: production Compose pins fixed, overridable IPAM subnets on gdot-edge / gdot-internal and static
/// IPs for caddy and prometheus on BOTH bridges (both are dual-homed, like api, so Docker DNS may route
/// their traffic to api over either bridge). The api trusts X-Forwarded-For only from caddy's two /32
/// addresses and serves /metrics only to loopback and prometheus's two /32 addresses.
/// Pure file-content checks plus isolated in-process hosts; no Docker and no .env file is read.
/// </summary>
public class ProxyAndMetricsPinningSec21ComposeTests
{
    private const string EdgeSubnet = "${GDOT_EDGE_SUBNET:-172.30.10.0/24}";
    private const string InternalSubnet = "${GDOT_INTERNAL_SUBNET:-172.30.20.0/24}";
    private const string CaddyEdge = "${GDOT_CADDY_EDGE_IP:-172.30.10.2}";
    private const string CaddyInternal = "${GDOT_CADDY_INTERNAL_IP:-172.30.20.2}";
    private const string PromEdge = "${GDOT_PROMETHEUS_EDGE_IP:-172.30.10.10}";
    private const string PromInternal = "${GDOT_PROMETHEUS_INTERNAL_IP:-172.30.20.10}";

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "deploy", "docker-compose.prod.yml"))
                && Directory.Exists(Path.Combine(dir.FullName, "server")))
                return dir.FullName;
            dir = dir.Parent;
        }
        throw new InvalidOperationException("Could not locate repo root from " + AppContext.BaseDirectory);
    }

    private static string[] ComposeLines() =>
        File.ReadAllText(Path.Combine(RepoRoot(), "deploy", "docker-compose.prod.yml"))
            .Replace("\r\n", "\n").Split('\n');

    /// <summary>Lines of the block whose header is exactly <paramref name="header"/>, excluding the header.</summary>
    private static List<string> Block(IReadOnlyList<string> lines, string header)
    {
        var indent = header.Length - header.TrimStart().Length;
        var start = -1;
        for (var i = 0; i < lines.Count; i++)
            if (lines[i] == header) { start = i; break; }
        Assert.True(start >= 0, $"block '{header.Trim()}' not found");
        var end = start + 1;
        while (end < lines.Count)
        {
            var line = lines[end];
            if (line.Trim().Length > 0 && line.Length - line.TrimStart().Length <= indent) break;
            end++;
        }
        return lines.Skip(start + 1).Take(end - start - 1).ToList();
    }

    private static List<string> TopLevel(string name) => Block(ComposeLines(), name + ":");

    private static List<string> Service(string name) => Block(TopLevel("services"), "  " + name + ":");

    private static List<string> Code(IEnumerable<string> lines) =>
        lines.Where(l => !l.TrimStart().StartsWith('#')).ToList();

    private static string Unquote(string v)
    {
        v = v.Trim();
        return v.Length >= 2 && ((v[0] == '"' && v[^1] == '"') || (v[0] == '\'' && v[^1] == '\'')) ? v[1..^1] : v;
    }

    /// <summary>Environment entries of a service as key -> unquoted value (comment lines ignored).</summary>
    private static Dictionary<string, string> Environment(string service)
    {
        var env = Block(Service(service), "    environment:");
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var line in Code(env))
        {
            var mm = Regex.Match(line, @"^      ([A-Za-z0-9_]+):\s*(.*)$");
            if (mm.Success) result[mm.Groups[1].Value] = Unquote(mm.Groups[2].Value);
        }
        return result;
    }

    /// <summary>network name -> ipv4_address (null for list-form attachments) of a service.</summary>
    private static Dictionary<string, string?> ServiceNetworks(string service)
    {
        var nets = Code(Block(Service(service), "    networks:"));
        var result = new Dictionary<string, string?>(StringComparer.Ordinal);
        for (var i = 0; i < nets.Count; i++)
        {
            var line = nets[i];
            if (line.StartsWith("      - ", StringComparison.Ordinal))
            {
                result[Unquote(line[8..])] = null;
            }
            else if (line.StartsWith("      ", StringComparison.Ordinal) && !line.StartsWith("       ", StringComparison.Ordinal)
                     && line.TrimEnd().EndsWith(':'))
            {
                var name = Unquote(line.Trim()[..^1]);
                string? ip = null;
                for (var j = i + 1; j < nets.Count && nets[j].StartsWith("        ", StringComparison.Ordinal); j++)
                {
                    var t = nets[j].Trim();
                    if (t.StartsWith("ipv4_address:", StringComparison.Ordinal))
                        ip = Unquote(t["ipv4_address:".Length..]);
                }
                result[name] = ip;
            }
        }
        return result;
    }

    private static string? Subnet(string network)
    {
        var block = Code(Block(TopLevel("networks"), "  " + network + ":"));
        var line = block.FirstOrDefault(l => l.TrimStart().StartsWith("- subnet:", StringComparison.Ordinal));
        return line is null ? null : Unquote(line.Trim()["- subnet:".Length..]);
    }

    // ---------------------------------------------------------------- IPAM subnets

    [Fact]
    public void Networks_have_explicit_overridable_ipam_subnets_and_keep_sec17_isolation()
    {
        Assert.Equal(EdgeSubnet, Subnet("gdot-edge"));
        Assert.Equal(InternalSubnet, Subnet("gdot-internal"));
        var internalNet = Block(TopLevel("networks"), "  gdot-internal:");
        Assert.Contains("    internal: true", internalNet);
        var edgeNet = Block(TopLevel("networks"), "  gdot-edge:");
        Assert.DoesNotContain("    internal: true", edgeNet);
    }

    // ---------------------------------------------------------------- static IPs

    [Fact]
    public void Caddy_has_static_ips_on_both_bridges()
    {
        var nets = ServiceNetworks("caddy");
        Assert.Equal(2, nets.Count);
        Assert.Equal(CaddyEdge, nets["gdot-edge"]);
        Assert.Equal(CaddyInternal, nets["gdot-internal"]);
    }

    [Fact]
    public void Prometheus_has_static_ips_on_both_bridges()
    {
        var nets = ServiceNetworks("prometheus");
        Assert.Equal(2, nets.Count);
        Assert.Equal(PromEdge, nets["gdot-edge"]);
        Assert.Equal(PromInternal, nets["gdot-internal"]);
    }

    [Fact]
    public void Api_keeps_dynamic_ips_on_both_bridges_so_it_can_scale()
    {
        var nets = ServiceNetworks("api");
        Assert.Equal(2, nets.Count);
        Assert.Null(nets["gdot-edge"]);
        Assert.Null(nets["gdot-internal"]);
        Assert.DoesNotContain(Code(Service("api")), l => l.Contains("ipv4_address", StringComparison.Ordinal));
    }

    [Fact]
    public void Static_ip_defaults_are_distinct_and_lie_inside_their_subnet()
    {
        static string Default(string expr)
        {
            var mm = Regex.Match(expr, @"^${[A-Z0-9_]+:-(.+)\}$".Replace("${", @"\$\{"));
            Assert.True(mm.Success, "not an overridable expression: " + expr);
            return mm.Groups[1].Value;
        }

        var edge = Default(EdgeSubnet);
        var internalNet = Default(InternalSubnet);
        Assert.EndsWith("/24", edge);
        Assert.EndsWith("/24", internalNet);
        var edgePrefix = edge[..edge.LastIndexOf('.')];
        var internalPrefix = internalNet[..internalNet.LastIndexOf('.')];
        Assert.NotEqual(edgePrefix, internalPrefix);

        Assert.StartsWith(edgePrefix + ".", Default(CaddyEdge));
        Assert.StartsWith(edgePrefix + ".", Default(PromEdge));
        Assert.StartsWith(internalPrefix + ".", Default(CaddyInternal));
        Assert.StartsWith(internalPrefix + ".", Default(PromInternal));

        var all = new[] { CaddyEdge, CaddyInternal, PromEdge, PromInternal }.Select(Default).ToList();
        Assert.Equal(all.Count, all.Distinct().Count());
        // .0 (network), .1 (bridge gateway) and .255 (broadcast) are never assigned to containers.
        foreach (var ip in all)
        {
            var last = int.Parse(ip[(ip.LastIndexOf('.') + 1)..]);
            Assert.InRange(last, 2, 254);
        }
    }

    // ---------------------------------------------------------------- api trust lists

    [Fact]
    public void Api_trusts_forwarded_headers_only_from_caddy_pinned_ips()
    {
        var env = Environment("api");
        Assert.DoesNotContain(env.Keys, k => k.StartsWith("ReverseProxy__KnownNetworks", StringComparison.Ordinal));
        var compose = string.Join("\n", Code(ComposeLines()));
        foreach (var rfc1918 in new[] { "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16" })
            Assert.DoesNotContain(rfc1918, compose);

        var proxies = env.Where(kv => kv.Key.StartsWith("ReverseProxy__KnownProxies__", StringComparison.Ordinal))
            .OrderBy(kv => kv.Key, StringComparer.Ordinal).ToList();
        // Indices 0 and 1 replace BOTH appsettings loopback defaults (127.0.0.1, ::1).
        Assert.Equal(["ReverseProxy__KnownProxies__0", "ReverseProxy__KnownProxies__1"], proxies.Select(p => p.Key));
        Assert.Equal(CaddyEdge, proxies[0].Value);
        Assert.Equal(CaddyInternal, proxies[1].Value);
        Assert.Equal("true", env["ReverseProxy__Enabled"]);
    }

    [Fact]
    public void Api_serves_metrics_only_to_loopback_and_prometheus_pinned_slash32s()
    {
        var env = Environment("api");
        Assert.Equal("false", env["Observability__AllowPrivateNetworkMetrics"]);
        var cidrs = env.Where(kv => kv.Key.StartsWith("Observability__AllowedMetricsCidrs__", StringComparison.Ordinal))
            .OrderBy(kv => kv.Key, StringComparer.Ordinal).Select(kv => kv.Value).ToList();
        Assert.Equal([PromInternal + "/32", PromEdge + "/32"], cidrs);
    }

    [Fact]
    public void Prometheus_still_scrapes_api_by_service_name_and_caddy_still_proxies_to_api()
    {
        var prom = File.ReadAllText(Path.Combine(RepoRoot(), "deploy", "observability", "prometheus.yml"));
        Assert.Contains("api:8080", prom);
        var caddy = File.ReadAllText(Path.Combine(RepoRoot(), "deploy", "Caddyfile"));
        Assert.Contains("reverse_proxy api:8080", caddy);
    }

    [Fact]
    public void Env_template_and_operations_guide_document_the_overrides()
    {
        var ops = File.ReadAllText(Path.Combine(RepoRoot(), "docs", "OPERATIONS.md"));
        var agents = File.ReadAllText(Path.Combine(RepoRoot(), "deploy", "AGENTS.md"));
        var template = Path.Combine(RepoRoot(), "deploy", ".env.prod.example");
        foreach (var v in new[]
                 {
                     "GDOT_EDGE_SUBNET", "GDOT_INTERNAL_SUBNET", "GDOT_CADDY_EDGE_IP", "GDOT_CADDY_INTERNAL_IP",
                     "GDOT_PROMETHEUS_EDGE_IP", "GDOT_PROMETHEUS_INTERNAL_IP",
                 })
        {
            Assert.Contains(v, ops);
            if (File.Exists(template)) Assert.Contains(v, File.ReadAllText(template));
        }
        Assert.Contains("SEC-21", ops);
        Assert.Contains("SEC-21", agents);
    }
}

/// <summary>
/// SEC-21 runtime behaviour on the real Program with the production Compose trust settings:
/// X-Forwarded-For is honoured only from caddy's two pinned addresses, and /metrics is served only to
/// loopback and prometheus's two pinned addresses. TestServer has no TCP peer, so a startup filter sets
/// RemoteIpAddress from X-Test-Peer-Ip.
/// </summary>
[Collection("Integration")]
public sealed class ProxyAndMetricsPinningSec21RuntimeTests
{
    private const string PeerHeader = "X-Test-Peer-Ip";
    private readonly GdotChatWebApplicationFactory _factory;

    public ProxyAndMetricsPinningSec21RuntimeTests(GdotChatWebApplicationFactory factory) => _factory = factory;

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

    /// <summary>Production Compose values (defaults) for the SEC-21 trust settings.</summary>
    private static readonly (string Key, string Value)[] ProdTrustSettings =
    [
        ("ReverseProxy:Enabled", "true"),
        ("ReverseProxy:ForwardLimit", "1"),
        ("ReverseProxy:KnownProxies:0", "172.30.10.2"),
        ("ReverseProxy:KnownProxies:1", "172.30.20.2"),
        ("Observability:AllowPrivateNetworkMetrics", "false"),
        ("Observability:AllowedMetricsCidrs:0", "172.30.20.10/32"),
        ("Observability:AllowedMetricsCidrs:1", "172.30.10.10/32"),
    ];

    private WebApplicationFactory<Program> Host(bool tightUsernameLimit)
    {
        var overrides = ProdTrustSettings.ToDictionary(s => s.Key, s => (string?)s.Value);
        // EnvironmentHostFactory disables startup migration; migrate so these hosts never depend on
        // another test having initialised the shared test database first.
        overrides["Database:MigrateOnStartup"] = "true";
        if (tightUsernameLimit)
        {
            overrides["RateLimits:UsernameCheckPermitLimit"] = "2";
            overrides["RateLimits:UsernameCheckWindowSeconds"] = "3600";
        }
        // Each host is a fresh app instance (fresh in-memory limiter state), and runs in the Testing environment so Staging/Production HTTPS redirection does not interfere.
        var env = new EnvironmentHostFactory("Testing", _factory.ConnectionString, overrides);
        return env.WithWebHostBuilder(b =>
            b.ConfigureTestServices(s => s.AddTransient<IStartupFilter, PeerIpStartupFilter>()));
    }

    private static async Task<HttpStatusCode> UsernameCheckAsync(HttpClient c, string peer, string forwardedFor)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get,
            "/v1/accounts/username-available?username=sec21" + Guid.NewGuid().ToString("N")[..10]);
        req.Headers.Add(PeerHeader, peer);
        req.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        using var res = await c.SendAsync(req);
                return res.StatusCode;
    }

    private static async Task<HttpStatusCode> MetricsAsync(HttpClient c, string peer, params (string, string)[] headers)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, "/metrics");
        req.Headers.Add(PeerHeader, peer);
        foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
        using var res = await c.SendAsync(req);
        return res.StatusCode;
    }

    // ---------------------------------------------------------------- forwarded headers

    [Theory]
    [InlineData("172.30.10.2")]             // caddy on gdot-edge
    [InlineData("172.30.20.2")]             // caddy on gdot-internal
    [InlineData("::ffff:172.30.10.2")]      // IPv4-mapped spelling of caddy
    [InlineData("::ffff:172.30.20.2")]
    public async Task XForwardedFor_FromCaddyPinnedIps_IsHonoured(string caddyPeer)
    {
        using var host = Host(tightUsernameLimit: true);
        using var c = host.CreateClient();
        const string a = "203.0.113.21";
        const string b = "198.51.100.22";
        Assert.Equal(HttpStatusCode.OK, await UsernameCheckAsync(c, caddyPeer, a));
        Assert.Equal(HttpStatusCode.OK, await UsernameCheckAsync(c, caddyPeer, a));
        Assert.Equal(HttpStatusCode.TooManyRequests, await UsernameCheckAsync(c, caddyPeer, a));
        // A different real client behind the same caddy gets its own bucket.
        Assert.Equal(HttpStatusCode.OK, await UsernameCheckAsync(c, caddyPeer, b));
    }

    [Theory]
    [InlineData("172.30.10.3")]        // another container on caddy's gdot-edge bridge
    [InlineData("172.30.10.10")]       // prometheus on gdot-edge
    [InlineData("172.30.20.10")]       // prometheus on gdot-internal
    [InlineData("172.30.20.3")]        // another container on gdot-internal
    [InlineData("10.0.0.5")]           // formerly trusted RFC1918
    [InlineData("192.168.1.5")]        // formerly trusted RFC1918
    [InlineData("172.16.0.5")]         // formerly trusted RFC1918
    [InlineData("127.0.0.1")]          // appsettings loopback default, replaced by Compose indices 0/1
    [InlineData("::1")]
    public async Task XForwardedFor_FromAnyOtherPeer_IsIgnored(string peer)
    {
        using var host = Host(tightUsernameLimit: true);
        using var c = host.CreateClient();
        var codes = new List<HttpStatusCode>();
        // Rotating spoofed client IPs must NOT rotate the rate-limit bucket: all land on the peer's bucket.
        for (var i = 1; i <= 4; i++)
            codes.Add(await UsernameCheckAsync(c, peer, "203.0.113." + i));
        Assert.Equal(
            [HttpStatusCode.OK, HttpStatusCode.OK, HttpStatusCode.TooManyRequests, HttpStatusCode.TooManyRequests],
            codes);
    }

    [Fact]
    public void Configurator_WithProdPins_TrustsExactlyCaddyIps_AndNoNetworks()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ReverseProxy:Enabled"] = "true",
            ["ReverseProxy:KnownProxies:0"] = "172.30.10.2",
            ["ReverseProxy:KnownProxies:1"] = "172.30.20.2",
        }).Build();
        var opts = ForwardedHeadersConfigurator.Read(config);
        opts.KnownNetworks = [];
        var target = new ForwardedHeadersOptions();
        ForwardedHeadersConfigurator.Configure(target, opts);

        Assert.Empty(target.KnownIPNetworks);
        Assert.Contains(IPAddress.Parse("172.30.10.2"), target.KnownProxies);
        Assert.Contains(IPAddress.Parse("172.30.20.2"), target.KnownProxies);
        Assert.DoesNotContain(IPAddress.Loopback, target.KnownProxies);
        Assert.DoesNotContain(IPAddress.IPv6Loopback, target.KnownProxies);
        Assert.All(target.KnownProxies, ip =>
        {
            var v4 = ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
            Assert.Contains(v4.ToString(), new[] { "172.30.10.2", "172.30.20.2" });
        });
    }

    // ---------------------------------------------------------------- /metrics

    [Theory]
    [InlineData("172.30.20.10")]        // prometheus on gdot-internal
    [InlineData("172.30.10.10")]        // prometheus on gdot-edge
    [InlineData("::ffff:172.30.20.10")]
    [InlineData("::ffff:172.30.10.10")]
    [InlineData("127.0.0.1")]           // container-local health checks
    [InlineData("::1")]
    public async Task Metrics_AllowsPrometheusPinnedIps_AndLoopback(string peer)
    {
        using var host = Host(tightUsernameLimit: false);
        using var c = host.CreateClient();
        Assert.Equal(HttpStatusCode.OK, await MetricsAsync(c, peer));
    }

    [Theory]
    [InlineData("172.30.10.2")]         // caddy on gdot-edge
    [InlineData("172.30.20.2")]         // caddy on gdot-internal
    [InlineData("172.30.20.11")]        // another internal container
    [InlineData("172.30.10.3")]         // another edge container (grafana / glitchtip-web)
    [InlineData("172.30.20.9")]
    [InlineData("10.0.0.5")]
    [InlineData("192.168.1.5")]
    [InlineData("172.18.0.5")]
    [InlineData("fd00::5")]
    [InlineData("203.0.113.9")]
    public async Task Metrics_DeniesEveryOtherAddress(string peer)
    {
        using var host = Host(tightUsernameLimit: false);
        using var c = host.CreateClient();
        Assert.Equal(HttpStatusCode.Forbidden, await MetricsAsync(c, peer));
    }

    [Theory]
    [InlineData("172.30.20.10", "X-Forwarded-For")]
    [InlineData("172.30.10.10", "X-Forwarded-For")]
    [InlineData("172.30.20.10", "Forwarded")]
    [InlineData("127.0.0.1", "Forwarded")]
    public async Task Metrics_DeniesForwardedRequests_EvenFromAllowedAddresses(string peer, string header)
    {
        using var host = Host(tightUsernameLimit: false);
        using var c = host.CreateClient();
        var value = header == "Forwarded" ? "for=203.0.113.42" : "203.0.113.42";
        Assert.Equal(HttpStatusCode.Forbidden, await MetricsAsync(c, peer, (header, value)));
    }

    [Fact]
    public void MetricsAccessGuard_ProdPins_UnitLevel()
    {
        var opts = new ObservabilityOptions
        {
            AllowPrivateNetworkMetrics = false,
            AllowedMetricsCidrs = ["172.30.20.10/32", "172.30.10.10/32"],
        };
        static DefaultHttpContext Ctx(string ip, string? header = null)
        {
            var ctx = new DefaultHttpContext();
            ctx.Connection.RemoteIpAddress = IPAddress.Parse(ip);
            if (header is not null) ctx.Request.Headers[header] = "203.0.113.1";
            return ctx;
        }

        foreach (var ok in new[] { "172.30.20.10", "172.30.10.10", "::ffff:172.30.10.10", "127.0.0.1", "::1" })
            Assert.True(MetricsAccessGuard.IsAllowed(Ctx(ok), opts, isTesting: false), ok);
        foreach (var bad in new[] { "172.30.10.2", "172.30.20.2", "172.30.20.11", "172.30.10.11", "10.0.0.5", "192.168.1.5", "fd00::1", "203.0.113.9" })
            Assert.False(MetricsAccessGuard.IsAllowed(Ctx(bad), opts, isTesting: false), bad);
        Assert.False(MetricsAccessGuard.IsAllowed(Ctx("172.30.20.10", "X-Forwarded-For"), opts, isTesting: false));
        Assert.False(MetricsAccessGuard.IsAllowed(Ctx("172.30.10.10", "Forwarded"), opts, isTesting: false));
    }
}
