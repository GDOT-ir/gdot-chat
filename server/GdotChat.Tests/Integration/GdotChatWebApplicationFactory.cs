using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Testcontainers.PostgreSql;

namespace GdotChat.Tests.Integration;

public sealed class GdotChatWebApplicationFactory : WebApplicationFactory<Program>, IAsyncLifetime
{
    private readonly PostgreSqlContainer _postgres = new PostgreSqlBuilder("postgres:18-alpine")
        .WithDatabase("gdotchat_test")
        .WithUsername("gdot")
        .WithPassword("gdot_test")
        .Build();

    private string? _connectionString;

    /// <summary>Test-only KT seed (32 bytes, not a secret: it exists only in this test suite).</summary>
    public const string TestKtSeedBase64 = "Z2RvdC10ZXN0LWt0LXNlZWQtMzItYnl0ZXMtLS0tLS0=";

    /// <summary>Connection string of the shared test database (for hosts built with other environments).</summary>
    public string ConnectionString =>
        _connectionString
        ?? Environment.GetEnvironmentVariable("GDOT_INTEGRATION_PG")
        ?? "Host=127.0.0.1;Port=5432;Database=gdotchat_test;Username=gdot;Password=gdot_test";

    /// <summary>
    /// Kept for the identity suites written before the step-11 cutover: MIK accounts, signed device
    /// lists, KT and challenge login are always on now, so this is the factory itself.
    /// </summary>
    public WebApplicationFactory<Program> IdentityHost => this;

    /// <summary>Every test client is a current app (the step-11 version gate answers 426 otherwise).</summary>
    protected override void ConfigureClient(HttpClient client)
    {
        base.ConfigureClient(client);
        client.DefaultRequestHeaders.Add(GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName, CurrentClientVersion);
    }

    public const string CurrentClientVersion = "0.4.0";

    public async Task InitializeAsync()
    {
        var external = Environment.GetEnvironmentVariable("GDOT_INTEGRATION_PG");
        if (!string.IsNullOrWhiteSpace(external))
        {
            _connectionString = external;
            return;
        }

        await _postgres.StartAsync();
        _connectionString = _postgres.GetConnectionString();
    }

    public new async Task DisposeAsync()
    {
        await _postgres.DisposeAsync();
        await base.DisposeAsync();
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment("Testing");
        builder.UseSetting("Jwt:SigningKey", "testing-signing-key-min-32-characters-long!!");
        // A fixed throwaway KT key so every host built from this factory signs heads with the same key.
        builder.UseSetting("Kt:SigningKey", TestKtSeedBase64);

        var cs = _connectionString
            ?? Environment.GetEnvironmentVariable("GDOT_INTEGRATION_PG")
            ?? "Host=127.0.0.1;Port=5432;Database=gdotchat_test;Username=gdot;Password=gdot_test";
        builder.UseSetting("ConnectionStrings:Default", cs);

        // Unlimited ASP.NET rate limits for general integration tests.
        // Rate-limit suites use RateLimitedWebApplicationFactory instead.
        ApplyUnlimitedAspNetRateLimits(builder);

        // Also raise pre-key fetch limiter (custom service) for general tests.
        builder.UseSetting("RateLimits:PreKeyFetchCallerPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:PreKeyFetchTargetPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:PreKeyFetchCallerWindowSeconds", "3600");
        builder.UseSetting("RateLimits:PreKeyFetchTargetWindowSeconds", "3600");
        builder.UseSetting("RateLimits:SessionResetPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:SessionResetWindowSeconds", "3600");

        builder.ConfigureTestServices(services =>
        {
            var descriptors = services
                .Where(d =>
                    d.ServiceType == typeof(DbContextOptions<AppDbContext>)
                    || d.ServiceType == typeof(DbContext)
                    || d.ServiceType == typeof(AppDbContext))
                .ToList();

            foreach (var descriptor in descriptors)
                services.Remove(descriptor);

            services.AddDbContext<AppDbContext>(options =>
                options.UseNpgsql(cs));
            services.AddScoped<DbContext>(sp => sp.GetRequiredService<AppDbContext>());
        });
    }

    internal static void ApplyUnlimitedAspNetRateLimits(IWebHostBuilder builder)
    {
        builder.UseSetting("RateLimits:AuthRegisterPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:AuthLoginPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:AuthRefreshPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:MessagesSendPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:UsersSearchPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:GroupsCreatePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:GroupsMutatePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:GroupsSendPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:LinkCreatePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:LinkPollPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:UsernameCheckPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("Attachments:CreatePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("Attachments:ChunkPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:FederationLookupPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:FederationSendPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:FederationMediaPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:KtPublicPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:KtWitnessPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:UpdatesManifestPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:UpdatesApkPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:PushTokenPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:PushProbePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:PreKeyUploadPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:GlobalPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:MessageAckPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:MessagesPendingPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:AttachmentLifecyclePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:HistoryBlobLifecyclePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:LinkSessionApprovePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:LinkSessionReadPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:AuthSessionPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:DeliveryAccessUpdatePermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:GroupReadPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:AccountReadPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:KtReadPermitLimit", int.MaxValue.ToString());
        builder.UseSetting("RateLimits:ProfileReadPermitLimit", int.MaxValue.ToString());
    }
}
