using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using GdotChat.Api.Observability;
using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class ObservabilityEndpointsTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public ObservabilityEndpointsTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    [Fact]
    public async Task Health_Returns200OkWithStatusOk()
    {
        using var client = _factory.CreateClient();
        var res = await client.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        var body = await res.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("ok", body.GetProperty("status").GetString());
    }

    [Fact]
    public async Task Ready_Returns200ReadyWithPostgresOkAndMinioSkippedInTesting()
    {
        using var client = _factory.CreateClient();
        var res = await client.GetAsync("/ready");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        var body = await res.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("ready", body.GetProperty("status").GetString());
        var checks = body.GetProperty("checks");
        Assert.Equal("ok", checks.GetProperty("postgres").GetString());
        Assert.Equal("skipped", checks.GetProperty("minio").GetString());
    }

    [Fact]
    public async Task Ready_Returns503WhenPostgresIsUnreachable_WithoutLeakingConnectionString()
    {
        using var badFactory = _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Database:MigrateOnStartup", "false");
            builder.ConfigureServices(services =>
            {
                var descriptor = services.SingleOrDefault(d => d.ServiceType == typeof(DbContextOptions<AppDbContext>));
                if (descriptor is not null) services.Remove(descriptor);
                services.AddDbContext<AppDbContext>(opts =>
                    opts.UseNpgsql("Host=127.0.0.1;Port=1;Database=nonexistent;Username=secretuser;Password=supersecretpass;Timeout=1"));
            });
        });

        using var client = badFactory.CreateClient();
        var res = await client.GetAsync("/ready");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);

        var raw = await res.Content.ReadAsStringAsync();
        Assert.DoesNotContain("supersecretpass", raw, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("secretuser", raw, StringComparison.OrdinalIgnoreCase);

        using var doc = JsonDocument.Parse(raw);
        Assert.Equal("not_ready", doc.RootElement.GetProperty("status").GetString());
        Assert.Equal("unhealthy", doc.RootElement.GetProperty("checks").GetProperty("postgres").GetString());
    }

    [Fact]
    public async Task Metrics_ReturnsValidPrometheusText_IncrementsHttpCounter_AndContainsZeroPii()
    {
        using var client = _factory.CreateClient();

        // Trigger a known HTTP request so gdot_http_requests_total has at least one GET 2xx sample.
        var health = await client.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);

        var res = await client.GetAsync("/metrics");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Contains("text/plain", res.Content.Headers.ContentType?.MediaType ?? "");

        var text = await res.Content.ReadAsStringAsync();
        Assert.Contains("# TYPE gdot_http_requests_total counter", text);
        Assert.Contains("gdot_http_requests_total{method=\"GET\",status_class=\"2xx\"}", text);
        Assert.Contains("# TYPE gdot_http_request_duration_ms histogram", text);
        Assert.Contains("gdot_http_request_duration_ms_bucket{le=\"+Inf\"}", text);
        Assert.Contains("# TYPE gdot_signalr_connections_active gauge", text);
        Assert.Contains("# TYPE gdot_process_working_set_bytes gauge", text);
        Assert.Contains("# TYPE gdot_process_uptime_seconds gauge", text);
        Assert.Contains("# TYPE gdot_gc_heap_bytes gauge", text);
        // Zero per-user or per-route labels
        Assert.DoesNotContain("user_id=", text);
        Assert.DoesNotContain("device_id=", text);
        Assert.DoesNotContain("/v1/", text);
    }

    [Fact]
    public async Task Metrics_RejectsForwardedRequests_With403Forbidden()
    {
        using var client = _factory.CreateClient();

        using var xffReq = new HttpRequestMessage(HttpMethod.Get, "/metrics");
        xffReq.Headers.Add("X-Forwarded-For", "203.0.113.42");
        var xffRes = await client.SendAsync(xffReq);
        Assert.Equal(HttpStatusCode.Forbidden, xffRes.StatusCode);

        using var fwdReq = new HttpRequestMessage(HttpMethod.Get, "/metrics");
        fwdReq.Headers.Add("Forwarded", "for=203.0.113.42");
        var fwdRes = await client.SendAsync(fwdReq);
        Assert.Equal(HttpStatusCode.Forbidden, fwdRes.StatusCode);
    }

    [Fact]
    public void MetricsAccessGuard_EnforcesLoopbackAndPrivateNetworkRules()
    {
        var opts = new ObservabilityOptions { AllowPrivateNetworkMetrics = true };

        DefaultHttpContext MakeCtx(string? ip, string? xff = null)
        {
            var ctx = new DefaultHttpContext();
            if (ip is not null) ctx.Connection.RemoteIpAddress = IPAddress.Parse(ip);
            if (xff is not null) ctx.Request.Headers["X-Forwarded-For"] = xff;
            return ctx;
        }

        Assert.True(MetricsAccessGuard.IsAllowed(MakeCtx("127.0.0.1"), opts, isTesting: false));
        Assert.True(MetricsAccessGuard.IsAllowed(MakeCtx("::1"), opts, isTesting: false));
        Assert.True(MetricsAccessGuard.IsAllowed(MakeCtx("172.18.0.5"), opts, isTesting: false));
        Assert.True(MetricsAccessGuard.IsAllowed(MakeCtx("10.0.0.12"), opts, isTesting: false));
        Assert.False(MetricsAccessGuard.IsAllowed(MakeCtx("203.0.113.9"), opts, isTesting: false));
        Assert.False(MetricsAccessGuard.IsAllowed(MakeCtx("127.0.0.1", xff: "203.0.113.9"), opts, isTesting: false));
        Assert.False(MetricsAccessGuard.IsAllowed(MakeCtx(null), opts, isTesting: false));

        var strictOpts = new ObservabilityOptions
        {
            AllowPrivateNetworkMetrics = false,
            AllowedMetricsCidrs = ["10.99.0.0/24"],
        };
        Assert.False(MetricsAccessGuard.IsAllowed(MakeCtx("172.18.0.5"), strictOpts, isTesting: false));
        Assert.True(MetricsAccessGuard.IsAllowed(MakeCtx("10.99.0.42"), strictOpts, isTesting: false));
    }
}
