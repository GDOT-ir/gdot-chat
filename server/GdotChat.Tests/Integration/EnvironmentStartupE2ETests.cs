using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-02 end to end: the real Program booted per environment. Startup key rules, and Swagger / CORS
/// behaviour per environment. Each test builds its own host and its own users.
/// </summary>
[Collection("Integration")]
public sealed class EnvironmentStartupE2ETests : IDisposable
{
    private const string RealKey = "staging-signing-key-for-tests-0123456789abcdef";
    private readonly GdotChatWebApplicationFactory _shared;
    private readonly string _keyDir = Path.Combine(Path.GetTempPath(), "gdot-envtest-" + Guid.NewGuid().ToString("N"));

    public EnvironmentStartupE2ETests(GdotChatWebApplicationFactory shared)
    {
        _shared = shared;
        // Make sure the shared database is migrated (the shared Testing host migrates on start).
        using var _ = shared.CreateClient();
    }

    public void Dispose()
    {
        if (Directory.Exists(_keyDir)) Directory.Delete(_keyDir, recursive: true);
    }

    private EnvironmentHostFactory Host(string env, Dictionary<string, string?>? settings = null) =>
        new(env, _shared.ConnectionString, settings);

    private static HttpRequestMessage Preflight(string origin) =>
        new(HttpMethod.Options, "/v1/auth/login")
        {
            Headers =
            {
                { "Origin", origin },
                { "Access-Control-Request-Method", "POST" },
                { "Access-Control-Request-Headers", "content-type" },
            },
        };

    [Theory]
    [InlineData("Staging")]
    [InlineData("Production")]
    public void NonDevelopment_WithoutKey_RefusesToStart(string env)
    {
        using var host = Host(env, new() { ["urls"] = "http://127.0.0.1:5066" });
        var error = host.TryStart();
        Assert.NotNull(error);
        Assert.Contains("Jwt:SigningKey is missing", EnvironmentHostFactory.Messages(error));
    }

    [Fact]
    public void Development_NonLoopbackBind_WithoutKey_RefusesToStart_AndWritesNoKeyFile()
    {
        var keyFile = Path.Combine(_keyDir, "k");
        using var host = Host("Development", new()
        {
            ["urls"] = "https://0.0.0.0:5067;http://0.0.0.0:5066",
            ["Jwt:DevelopmentKeyFile"] = keyFile,
        });
        var error = host.TryStart();
        Assert.NotNull(error);
        Assert.Contains("non-loopback", EnvironmentHostFactory.Messages(error));
        Assert.False(File.Exists(keyFile));
    }

    [Fact]
    public async Task Development_NonLoopbackBind_WithConfiguredKey_Starts()
    {
        using var host = Host("Development", new()
        {
            ["urls"] = "http://0.0.0.0:5066",
            ["Jwt:SigningKey"] = RealKey,
            ["Jwt:DevelopmentKeyFile"] = Path.Combine(_keyDir, "unused"),
        });
        using var client = host.CreateClient();
        var auth = await client.RegisterAsync();
        Assert.False(string.IsNullOrEmpty(auth.AccessToken));
        Assert.False(File.Exists(Path.Combine(_keyDir, "unused")));
    }

    [Fact]
    public async Task Development_Loopback_WithoutKey_PersistsKey_TokensSurviveRestart()
    {
        var keyFile = Path.Combine(_keyDir, "dev-key");
        var settings = new Dictionary<string, string?>
        {
            ["urls"] = "http://localhost:5066",
            ["Jwt:DevelopmentKeyFile"] = keyFile,
        };

        AuthResultDto auth;
        using (var first = Host("Development", settings))
        {
            using var client = first.CreateClient();
            auth = await client.RegisterAsync();
        }

        Assert.True(File.Exists(keyFile));
        using var second = Host("Development", settings);
        using var again = second.CreateClient();
        again.SetBearer(auth.AccessToken);
        var me = await again.GetAsync("/v1/devices/me");
        Assert.Equal(HttpStatusCode.OK, me.StatusCode);

        // A different machine (different key file) cannot accept that token.
        using var other = Host("Development", new()
        {
            ["urls"] = "http://localhost:5066",
            ["Jwt:DevelopmentKeyFile"] = Path.Combine(_keyDir, "other-machine"),
        });
        using var stranger = other.CreateClient();
        stranger.SetBearer(auth.AccessToken);
        Assert.Equal(HttpStatusCode.Unauthorized, (await stranger.GetAsync("/v1/devices/me")).StatusCode);
    }

    [Fact]
    public async Task Development_HasSwagger_AndAnyOriginCors()
    {
        using var host = Host("Development", new()
        {
            ["urls"] = "http://localhost:5066",
            ["Jwt:DevelopmentKeyFile"] = Path.Combine(_keyDir, "k"),
        });
        using var client = host.CreateClient();
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/swagger/v1/swagger.json")).StatusCode);

        var preflight = await client.SendAsync(Preflight("https://anything.example"));
        Assert.True(preflight.Headers.TryGetValues("Access-Control-Allow-Origin", out var allow));
        Assert.Equal("*", Assert.Single(allow));
    }

    [Fact]
    public async Task Staging_NoSwagger_CorsOnlyForConfiguredOrigins_ApiWorks()
    {
        using var host = Host("Staging", new()
        {
            ["urls"] = "http://127.0.0.1:5066",
            ["Jwt:SigningKey"] = RealKey,
            ["Cors:AllowedOrigins:0"] = "https://app.gdot.example",
        });
        using var client = host.CreateClient();

        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/swagger/v1/swagger.json")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/swagger/index.html")).StatusCode);

        var allowed = await client.SendAsync(Preflight("https://app.gdot.example"));
        Assert.True(allowed.Headers.TryGetValues("Access-Control-Allow-Origin", out var allow));
        Assert.Equal("https://app.gdot.example", Assert.Single(allow));

        var denied = await client.SendAsync(Preflight("https://evil.example"));
        Assert.False(denied.Headers.Contains("Access-Control-Allow-Origin"));

        // The API itself works with the real key (register + authenticated call).
        var auth = await client.RegisterAsync();
        client.SetBearer(auth.AccessToken);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/devices/me")).StatusCode);
    }

    [Fact]
    public async Task Staging_WithoutConfiguredOrigins_SendsNoCorsHeaders()
    {
        using var host = Host("Staging", new()
        {
            ["urls"] = "http://127.0.0.1:5066",
            ["Jwt:SigningKey"] = RealKey,
        });
        using var client = host.CreateClient();
        var preflight = await client.SendAsync(Preflight("https://anything.example"));
        Assert.False(preflight.Headers.Contains("Access-Control-Allow-Origin"));
    }

    [Fact]
    public void Staging_WildcardCorsOrigin_RefusesToStart()
    {
        using var host = Host("Staging", new()
        {
            ["Jwt:SigningKey"] = RealKey,
            ["Cors:AllowedOrigins:0"] = "*",
        });
        var error = host.TryStart();
        Assert.NotNull(error);
        Assert.Contains("Cors:AllowedOrigins", EnvironmentHostFactory.Messages(error));
    }

    [Fact]
    public async Task Staging_TokenFromAnotherKey_IsRejected()
    {
        AuthResultDto auth;
        using (var a = Host("Staging", new() { ["Jwt:SigningKey"] = RealKey }))
        {
            using var c = a.CreateClient();
            auth = await c.RegisterAsync();
        }

        using var b = Host("Staging", new() { ["Jwt:SigningKey"] = RealKey + "-different" });
        using var client = b.CreateClient();
        client.SetBearer(auth.AccessToken);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/v1/devices/me")).StatusCode);
    }
}
