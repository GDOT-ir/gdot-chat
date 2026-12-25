using System.Net;
using System.Net.Http.Headers;
using GdotChat.Api.Authorization;
using GdotChat.Application.Interfaces;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.IdentityModel.Tokens;
using System.Text;
using Xunit;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-49 Option 2 integration tests against real PostgreSQL and the full Program.cs pipeline:
///  - A test-only unmarked endpoint configured with the real AddScopePolicies() deny-all
///    FallbackPolicy is denied even with a valid full-session user JWT (403 Forbidden) and
///    rejected anonymously (401/403).
///  - Real Program.cs SignalR hubs (/hubs/messages and /hubs/notify) remain reachable for
///    authenticated users with matching scopes, and reject wrong scopes with 403.
/// </summary>
[Collection("Integration")]
public sealed class FallbackPolicyIntegrationSec49Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public FallbackPolicyIntegrationSec49Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task UnmarkedEndpoint_IsDenied_EvenWithValidSessionToken()
    {
        // Mint a real full-session JWT from the live server factory.
        var username = $"sec49_{Guid.NewGuid():N}"[..22].ToLowerInvariant();
        using var setup = _factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));

        // Boot a tiny test-only host using the exact same AddScopePolicies() extension from GdotChat.Api.
        const string signingKey = "testing-signing-key-min-32-characters-long!!";
        using var host = await new HostBuilder()
            .ConfigureWebHost(web =>
            {
                web.UseTestServer();
                web.ConfigureServices(services =>
                {
                    services.AddRouting();
                    services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
                        .AddJwtBearer(options =>
                        {
                            options.TokenValidationParameters = new TokenValidationParameters
                            {
                                ValidateIssuer = false,
                                ValidateAudience = false,
                                ValidateLifetime = true,
                                ValidateIssuerSigningKey = true,
                                IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(signingKey)),
                            };
                        });
                    services.AddSingleton<Microsoft.AspNetCore.Authorization.IAuthorizationHandler, ScopeAuthorizationHandler>();
                    services.AddAuthorization(options => options.AddScopePolicies());
                });
                web.Configure(app =>
                {
                    app.UseRouting();
                    app.UseAuthentication();
                    app.UseAuthorization();
                    app.UseEndpoints(endpoints =>
                    {
                        // Intentionally NO .RequireAuthorization() and NO .AllowAnonymous()!
                        endpoints.MapGet("/v1/__sec49_unmarked_probe", () => Results.Text("should-never-execute"));
                    });
                });
            })
            .StartAsync();

        var client = host.GetTestClient();

        // 1. Anonymous caller is rejected (401/403).
        using (var anonRes = await client.GetAsync("/v1/__sec49_unmarked_probe"))
            Assert.True(
                anonRes.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden,
                $"Expected 401/403 for anonymous unmarked endpoint, got {anonRes.StatusCode}");

        // 2. Valid authenticated user with full session token is STILL denied (403 Forbidden).
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", auth.AccessToken);
        using (var userRes = await client.GetAsync("/v1/__sec49_unmarked_probe"))
        {
            Assert.Equal(HttpStatusCode.Forbidden, userRes.StatusCode);
            var body = await userRes.Content.ReadAsStringAsync();
            Assert.DoesNotContain("should-never-execute", body);
        }

        // 3. Truly unmatched routes still return 404 Not Found (both anonymous and authenticated).
        using (var missingAuthed = await client.GetAsync("/v1/__sec49_does_not_exist"))
            Assert.Equal(HttpStatusCode.NotFound, missingAuthed.StatusCode);
        client.DefaultRequestHeaders.Authorization = null;
        using (var missingAnon = await client.GetAsync("/v1/__sec49_does_not_exist"))
            Assert.Equal(HttpStatusCode.NotFound, missingAnon.StatusCode);
    }

    [Fact]
    public async Task SignalRHubs_RemainAccessible_ForAuthenticatedUsersWithMatchingScope()
    {
        var username = $"sec49h_{Guid.NewGuid():N}"[..22].ToLowerInvariant();
        using var setup = _factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));

        // Full session token grants messages scope for /hubs/messages.
        using (var msgClient = TestFlows.ClientFor(_factory, auth))
        using (var res = await msgClient.PostAsync("/hubs/messages/negotiate?negotiateVersion=1", content: null))
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        // Mint a notify-only token via the real server token service for /hubs/notify.
        string notifyToken;
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var jwt = scope.ServiceProvider.GetRequiredService<IJwtTokenService>();
            var user = await db.Users.AsNoTracking().SingleAsync(u => u.Id == auth.UserId);
            var device = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == auth.DeviceId);
            notifyToken = jwt.CreateNotifyToken(user, device);
        }

        using var notifyClient = _factory.CreateClient();
        notifyClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", notifyToken);

        using (var notifyOk = await notifyClient.PostAsync("/hubs/notify/negotiate?negotiateVersion=1", content: null))
            Assert.Equal(HttpStatusCode.OK, notifyOk.StatusCode);

        using (var wrongScope = await notifyClient.PostAsync("/hubs/messages/negotiate?negotiateVersion=1", content: null))
            Assert.Equal(HttpStatusCode.Forbidden, wrongScope.StatusCode);
    }
}
