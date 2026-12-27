using System.Net;
using System.Reflection;
using GdotChat.Api.Security;
using GdotChat.Application.Options;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Metadata;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Security;

/// <summary>
/// Scope B: verifies the written rationale behind every remaining by-design allow-list entry in
/// EndpointSecurityGuardsTests, WriteEndpointLimitsTests, and runtime SEC-47 chunk caps.
/// Does NOT delete or weaken any allow-list entry; fails honestly if any reason no longer holds.
/// </summary>
public sealed class AllowlistReasonVerificationTests : IClassFixture<EndpointSecurityGuardsTests.NoDbApiFactory>
{
    private readonly EndpointSecurityGuardsTests.NoDbApiFactory _factory;

    public AllowlistReasonVerificationTests(EndpointSecurityGuardsTests.NoDbApiFactory factory) => _factory = factory;

    private static Dictionary<string, (ControllerActionDescriptor Action, Endpoint Endpoint)> BuildActionMap(IServiceProvider sp)
    {
        var dataSource = sp.GetRequiredService<EndpointDataSource>();
        var map = new Dictionary<string, (ControllerActionDescriptor, Endpoint)>(StringComparer.Ordinal);
        foreach (var ep in dataSource.Endpoints)
        {
            var cad = ep.Metadata.GetMetadata<ControllerActionDescriptor>();
            if (cad is null) continue;
            var key = $"{cad.ControllerTypeInfo.Name}.{cad.MethodInfo.Name}";
            map.TryAdd(key, (cad, ep));
        }
        return map;
    }

    private sealed class ProductionApiFactory : WebApplicationFactory<Program>
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            builder.UseEnvironment("Production");
            builder.UseSetting("Jwt:SigningKey", "testing-production-signing-key-min-32-chars!!");
            builder.UseSetting("Kt:SigningKey", "Z2RvdC10ZXN0LWt0LXNlZWQtMzItYnl0ZXMtLS0tLS0=");
            builder.UseSetting("SealedSender:CertSigningKey", Convert.ToBase64String(Enumerable.Repeat((byte)0x11, 32).ToArray()));
            builder.UseSetting("Federation:Enabled", "false");
            builder.UseSetting("Updates:Enabled", "false");
            builder.UseSetting("Cors:AllowedOrigins:0", "https://app.example.com");
            builder.UseSetting("Database:MigrateOnStartup", "false");
            builder.UseSetting("ConnectionStrings:Default", "Host=127.0.0.1;Port=1;Database=unused;Username=u;Password=p");
            builder.UseSetting("Minio:Endpoint", "minio.internal:9000");
            builder.UseSetting("Minio:AccessKey", "test-access-key");
            builder.UseSetting("Minio:SecretKey", "test-secret-key-at-least-16");
            builder.UseSetting("Observability:MetricsScrapeToken", "test-metrics-scrape-token-1234567890");
            builder.UseSetting("Tls:PinSpkiHashes:0", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
            builder.ConfigureServices(services => services.RemoveAll<IHostedService>());
        }
    }

    [Fact]
    public void PublicByDesign_All25Entries_HaveRateLimitAndReviewedResponseShape()
    {
        var map = BuildActionMap(_factory.Services);
        var entries = EndpointSecurityGuardsTests.PublicEndpointAllowlist
            .Where(kv => kv.Value.TrackerId == "PUBLIC-BY-DESIGN")
            .ToList();
        Assert.Equal(26, entries.Count); // SEC-96: GET /v1/sealed/attachments/{id}

        var rateLimitOpts = _factory.Services.GetRequiredService<IOptions<RateLimiterOptions>>().Value;
        Assert.NotNull(rateLimitOpts.GlobalLimiter);

        var bannedEntityNames = new[] { "User", "Device", "MessageEnvelope", "Attachment", "HistoryBlob", "RefreshToken" };
        var failures = new List<string>();

        foreach (var (key, _) in entries)
        {
            if (!map.TryGetValue(key, out var item))
            {
                failures.Add($"{key}: action not found in EndpointDataSource.");
                continue;
            }

            var hasPolicyAttr = item.Action.MethodInfo.GetCustomAttribute<EnableRateLimitingAttribute>() is not null ||
                                item.Action.ControllerTypeInfo.GetCustomAttribute<EnableRateLimitingAttribute>() is not null;
            var hasDisableAttr = item.Action.MethodInfo.GetCustomAttribute<DisableRateLimitingAttribute>() is not null ||
                                 item.Action.ControllerTypeInfo.GetCustomAttribute<DisableRateLimitingAttribute>() is not null;

            if (hasDisableAttr)
                failures.Add($"{key}: has [DisableRateLimiting] despite PUBLIC-BY-DESIGN rationale.");
            if (!hasPolicyAttr && rateLimitOpts.GlobalLimiter is null)
                failures.Add($"{key}: lacks both [EnableRateLimiting] and GlobalLimiter.");

            var retName = item.Action.MethodInfo.ReturnType.Name;
            foreach (var ent in bannedEntityNames)
            {
                if (item.Action.MethodInfo.ReturnType.FullName?.Contains($".Entities.{ent}", StringComparison.Ordinal) == true)
                    failures.Add($"{key}: returns domain entity {ent} ({retName}) without auth.");
            }
        }

        Assert.True(failures.Count == 0, "PUBLIC-BY-DESIGN verification failures:\n" + string.Join("\n", failures));
    }

    [Fact]
    public void S2SFilterCovered_AllEntries_CarryS2SAuthFilterMetadata()
    {
        var map = BuildActionMap(_factory.Services);
        var keys = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var kv in EndpointSecurityGuardsTests.PublicEndpointAllowlist.Where(x => x.Value.TrackerId == "S2S-FILTER-COVERED"))
            keys.Add(kv.Key);
        foreach (var kv in EndpointSecurityGuardsTests.SensitiveGetAllowlist.Where(x => x.Value.TrackerId == "S2S-FILTER-COVERED"))
            keys.Add(kv.Key);
        foreach (var kv in WriteEndpointLimitsTests.KnownGaps.Where(x => x.Value.TrackerId == "S2S-FILTER-COVERED"))
            keys.Add(kv.Key);

        Assert.NotEmpty(keys);
        var failures = new List<string>();
        foreach (var key in keys)
        {
            if (!map.TryGetValue(key, out var item))
            {
                failures.Add($"{key}: action not found in EndpointDataSource.");
                continue;
            }

            var hasServiceFilterMeta = item.Endpoint.Metadata.OfType<ServiceFilterAttribute>()
                .Any(a => a.ServiceType.Name == "S2SAuthFilter");
            var hasFilterType = item.Action.FilterDescriptors
                .Any(fd => fd.Filter is ServiceFilterAttribute sfa && sfa.ServiceType.Name == "S2SAuthFilter");
            var hasAttrOnClass = item.Action.ControllerTypeInfo.GetCustomAttributes<ServiceFilterAttribute>()
                .Any(a => a.ServiceType.Name == "S2SAuthFilter");

            if (!hasServiceFilterMeta && !hasFilterType && !hasAttrOnClass)
                failures.Add($"{key}: listed as S2S-FILTER-COVERED but does not carry ServiceFilter(typeof(S2SAuthFilter)).");
        }

        Assert.True(failures.Count == 0, "S2S-FILTER-COVERED verification failures:\n" + string.Join("\n", failures));
    }

    [Fact]
    public async Task TestOnly_All5Routes_Return404InProductionHost()
    {
        using var prodFactory = new ProductionApiFactory();
        using var client = prodFactory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        client.DefaultRequestHeaders.Add(GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName, GdotChatWebApplicationFactory.CurrentClientVersion);

        var routes = new[]
        {
            "/v1/test-hooks/groups/hide-membership",
            "/v1/test-hooks/groups/ghost-member",
            "/v1/test-hooks/clock",
            "/v1/test-hooks/kt/fork",
            "/v1/test-hooks/kt/unfork",
        };

        Assert.Equal(5, EndpointSecurityGuardsTests.PublicEndpointAllowlist.Count(x => x.Value.TrackerId == "TEST-ONLY"));
        Assert.Equal(5, WriteEndpointLimitsTests.KnownGaps.Count(x => x.Value.TrackerId == "TEST-ONLY"));

        var failures = new List<string>();
        foreach (var route in routes)
        {
            using var res = await client.PostAsync(route, new StringContent("{}", System.Text.Encoding.UTF8, "application/json"));
            if (res.StatusCode != HttpStatusCode.NotFound)
                failures.Add($"POST {route} returned {(int)res.StatusCode} instead of 404 in Production host.");
        }

        // SEC-68: verify TestHooksController is absent from MVC discovery in Production, not just returning 404 from an action.
        var prodMap = BuildActionMap(prodFactory.Services);
        foreach (var key in prodMap.Keys.Where(k => k.StartsWith("TestHooksController.", StringComparison.Ordinal)))
            failures.Add($"TestHooksController action still registered in Production host: {key}");

        Assert.True(failures.Count == 0, "TEST-ONLY Production host failures:\n" + string.Join("\n", failures));
    }

    [Fact]
    public void GlobalCapCovered_All40Actions_InheritMax2MiBAndLackDisableRequestSizeLimit()
    {
        Assert.True(GlobalRequestBodySizeMiddleware.GlobalMaxRequestBodyBytes <= 2L * 1024L * 1024L,
            $"GlobalMaxRequestBodyBytes={GlobalRequestBodySizeMiddleware.GlobalMaxRequestBodyBytes} exceeds 2 MiB.");

        var map = BuildActionMap(_factory.Services);
        var entries = WriteEndpointLimitsTests.KnownGaps
            .Where(kv => kv.Value.TrackerId == "GLOBAL-CAP-COVERED")
            .ToList();
        Assert.Equal(40, entries.Count);

        var failures = new List<string>();
        foreach (var (key, _) in entries)
        {
            if (!map.TryGetValue(key, out var item))
            {
                failures.Add($"{key}: action not found in EndpointDataSource.");
                continue;
            }
            var hasDisable = item.Action.MethodInfo.GetCustomAttribute<DisableRequestSizeLimitAttribute>() is not null ||
                             item.Action.ControllerTypeInfo.GetCustomAttribute<DisableRequestSizeLimitAttribute>() is not null ||
                             item.Endpoint.Metadata.GetMetadata<DisableRequestSizeLimitAttribute>() is not null;
            var sizeMeta = item.Endpoint.Metadata.GetMetadata<IRequestSizeLimitMetadata>();
            var explicitlyUnlimited = sizeMeta is not null && sizeMeta.MaxRequestBodySize is null;
            if (hasDisable || explicitlyUnlimited)
                failures.Add($"{key}: listed as GLOBAL-CAP-COVERED but disables request size limit.");
        }

        Assert.True(failures.Count == 0, "GLOBAL-CAP-COVERED verification failures:\n" + string.Join("\n", failures));
    }

    public sealed class Sec47ChunkBoundsVerificationTests : IClassFixture<GdotChatWebApplicationFactory>
    {
        private readonly GdotChatWebApplicationFactory _pgFactory;

        public Sec47ChunkBoundsVerificationTests(GdotChatWebApplicationFactory pgFactory) => _pgFactory = pgFactory;

        [Fact]
        public async Task Sec47_ChunkUploadEndpoints_EnforceRuntimeChunkSizeBoundAndReturn413()
        {
            using var anon = _pgFactory.CreateClient();
            var auth = await anon.RegisterAsync();
            using var client = TestFlows.ClientFor(_pgFactory, auth);

            var attOpts = _pgFactory.Services.GetRequiredService<IOptions<AttachmentOptions>>().Value;
            var histOpts = _pgFactory.Services.GetRequiredService<IOptions<HistoryBlobOptions>>().Value;

            var oversizedAtt = new byte[attOpts.ChunkSizeBytes + AttachmentOptions.GcmTagBytes + 65_536 + 1024];
            var oversizedHist = new byte[histOpts.ChunkSizeBytes + 65_536 + 1024];

            var failures = new List<string>();

            using (var res = await client.PutAsync($"/v1/attachments/{Guid.NewGuid()}/chunks/0", new ByteArrayContent(oversizedAtt)))
            {
                if (res.StatusCode != HttpStatusCode.RequestEntityTooLarge)
                    failures.Add($"AttachmentsController.PutChunkAsync returned HTTP {(int)res.StatusCode} (expected 413 for {oversizedAtt.Length}B body; limit={attOpts.ChunkSizeBytes + AttachmentOptions.GcmTagBytes + 65_536}B).");
            }

            using (var res = await client.PutAsync($"/v1/history-blobs/{Guid.NewGuid()}/chunks/0", new ByteArrayContent(oversizedHist)))
            {
                if (res.StatusCode != HttpStatusCode.RequestEntityTooLarge)
                    failures.Add($"HistoryBlobsController.PutChunkAsync returned HTTP {(int)res.StatusCode} (expected 413 for {oversizedHist.Length}B body; limit={histOpts.ChunkSizeBytes + 65_536}B).");
            }

            using (var req = new HttpRequestMessage(HttpMethod.Put, $"/v1/sealed/attachments/{Guid.NewGuid()}/chunks/0"))
            {
                req.Headers.Add("X-Gdot-Upload-Token", Convert.ToBase64String(new byte[32]));
                req.Content = new ByteArrayContent(oversizedAtt);
                using var res = await anon.SendAsync(req);
                if (res.StatusCode != HttpStatusCode.RequestEntityTooLarge)
                    failures.Add($"SealedSenderController.PutAnonymousChunkAsync returned HTTP {(int)res.StatusCode} (expected 413 for {oversizedAtt.Length}B body; limit={attOpts.ChunkSizeBytes + AttachmentOptions.GcmTagBytes + 65_536}B).");
            }

            Assert.True(failures.Count == 0,
                "SEC-47 runtime ChunkSizeBytes 413 check failures:\n" + string.Join("\n", failures));
        }
    }
}

