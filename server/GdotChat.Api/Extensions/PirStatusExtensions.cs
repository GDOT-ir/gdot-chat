using System.Collections.Concurrent;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Http;
using GdotChat.Infrastructure.Pir;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace GdotChat.Api.Extensions;

/// <summary>
/// Lightweight per-account sliding-window limiter dedicated to PIR status endpoints (anti-DoS).
/// </summary>
public sealed class PirStatusRateLimiter
{
    private readonly ConcurrentDictionary<string, Queue<long>> _windows = new();

    public bool TryAcquire(Guid userId, string bucket, int limitPerMinute)
    {
        if (limitPerMinute <= 0) return false;
        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var cutoff = nowMs - 60_000;
        var key = $"{bucket}:{userId:N}";
        var queue = _windows.GetOrAdd(key, _ => new Queue<long>());
        lock (queue)
        {
            while (queue.Count > 0 && queue.Peek() < cutoff)
            {
                queue.Dequeue();
            }
            if (queue.Count >= limitPerMinute)
            {
                return false;
            }
            queue.Enqueue(nowMs);
            return true;
        }
    }
}

public static class PirStatusExtensions
{
    public static IServiceCollection AddPirStatus(this IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<PirStatusOptions>(configuration.GetSection(PirStatusOptions.SectionName));
        services.AddSingleton<IPirSlotAssignmentStore, EfPirSlotAssignmentStore>();
        services.AddSingleton<IPirSlotRegistry>(sp => new InMemoryPirSlotRegistry(sp.GetRequiredService<IPirSlotAssignmentStore>()));
        services.AddHostedService<PirSlotRegistryLoader>();
        // SEC-60: the sidecar client is created by the sanctioned hardened factory client
        // (response-size cap, finite timeout, HTTPS-only handler, no redirects). Its transport is
        // pinned to the local Unix socket / loopback by HttpPirSidecarClient.CreateLocalOnlyHandler.
        services.AddSafeOutboundHttpClient(HttpPirSidecarClient.HttpClientName, new OutboundHttpOptions
            {
                MaxResponseBytes = HttpPirSidecarClient.MaxResponseBytes,
                Timeout = TimeSpan.FromSeconds(30),
            })
            .ConfigurePrimaryHttpMessageHandler(sp => HttpPirSidecarClient.CreateLocalOnlyHandler(
                sp.GetRequiredService<IOptions<PirStatusOptions>>().Value));
        services.AddSingleton<IPirSidecarClient, HttpPirSidecarClient>();
        services.AddSingleton<PirStatusRateLimiter>();
        return services;
    }
}

/// <summary>Loads persisted PIR slot assignments into the in-memory registry before the server serves requests.</summary>
public sealed class PirSlotRegistryLoader(IPirSlotRegistry slots, Microsoft.Extensions.Logging.ILogger<PirSlotRegistryLoader> logger) : IHostedService
{
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        try
        {
            await slots.LoadAsync(cancellationToken);
        }
        catch (Exception ex)
        {
            // Database not migrated yet or unavailable: start empty; assignments are re-persisted on first use.
            logger.LogWarning(ex, "Could not load persisted PIR slot assignments at startup.");
        }
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
