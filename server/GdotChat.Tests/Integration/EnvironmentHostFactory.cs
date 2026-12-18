using GdotChat.Application.Interfaces;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Infrastructure.Storage;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Boots the real Program in an arbitrary environment (Development / Staging / Production) against the
/// shared test database, with in-memory attachment storage. Settings are explicit per test, and
/// Jwt:SigningKey defaults to "" so a developer's own user-secrets can never leak into a test.
/// </summary>
internal sealed class EnvironmentHostFactory : WebApplicationFactory<Program>
{
    private readonly string _environment;
    private readonly string _connectionString;
    private readonly IReadOnlyDictionary<string, string?> _settings;

    public EnvironmentHostFactory(
        string environment,
        string connectionString,
        IReadOnlyDictionary<string, string?>? settings = null)
    {
        _environment = environment;
        _connectionString = connectionString;
        _settings = settings ?? new Dictionary<string, string?>();
    }

    protected override void ConfigureClient(HttpClient client)
    {
        base.ConfigureClient(client);
        client.DefaultRequestHeaders.Add(GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName, GdotChatWebApplicationFactory.CurrentClientVersion);
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment(_environment);
        builder.UseSetting("ConnectionStrings:Default", _connectionString);
        builder.UseSetting("Jwt:SigningKey", "");
        // Never touch a developer's MinIO; storage is swapped for in-memory below.
        builder.UseSetting("Minio:AccessKey", "test-access-key");
        builder.UseSetting("Minio:SecretKey", "test-secret-key");
        builder.UseSetting("Minio:Endpoint", "127.0.0.1:1");
        builder.UseSetting("Database:MigrateOnStartup", "false");
        // The KT key is required in every environment since the step-11 cutover; tests that check the
        // missing-key failure override it with "".
        builder.UseSetting("Kt:SigningKey", GdotChatWebApplicationFactory.TestKtSeedBase64);
        builder.UseSetting("SealedSender:CertSigningKey", GdotChatWebApplicationFactory.TestKtSeedBase64);
        GdotChatWebApplicationFactory.ApplyUnlimitedAspNetRateLimits(builder);
        foreach (var (key, value) in _settings)
            builder.UseSetting(key, value ?? "");

        builder.ConfigureTestServices(services =>
        {
            foreach (var d in services.Where(d => d.ServiceType == typeof(IAttachmentStorage)).ToList())
                services.Remove(d);
            services.AddSingleton<IAttachmentStorage, InMemoryAttachmentStorage>();

            var descriptors = services
                .Where(d =>
                    d.ServiceType == typeof(DbContextOptions<AppDbContext>)
                    || d.ServiceType == typeof(DbContext)
                    || d.ServiceType == typeof(AppDbContext))
                .ToList();
            foreach (var descriptor in descriptors)
                services.Remove(descriptor);
            services.AddDbContext<AppDbContext>(options => options.UseNpgsql(_connectionString));
            services.AddScoped<DbContext>(sp => sp.GetRequiredService<AppDbContext>());
        });
    }

    /// <summary>Builds the host; returns the startup exception (unwrapped) or null when it started.</summary>
    public Exception? TryStart()
    {
        try
        {
            using var _ = CreateClient();
            return null;
        }
        catch (Exception e)
        {
            return e;
        }
    }

    public static string Messages(Exception e)
    {
        var parts = new List<string>();
        for (Exception? cur = e; cur is not null; cur = cur.InnerException)
            parts.Add(cur.Message);
        if (e is AggregateException agg)
            parts.AddRange(agg.InnerExceptions.Select(x => x.Message));
        return string.Join(" | ", parts);
    }
}
