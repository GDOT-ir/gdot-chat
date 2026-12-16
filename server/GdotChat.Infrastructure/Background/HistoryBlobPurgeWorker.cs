using GdotChat.Application.Interfaces;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace GdotChat.Infrastructure.Background;

/// <summary>Phase 3 round 1b: removes chat-history segments older than their 24 h TTL.</summary>
public class HistoryBlobPurgeWorker : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromMinutes(15);
    private readonly IServiceProvider _services;
    private readonly ILogger<HistoryBlobPurgeWorker> _logger;

    public HistoryBlobPurgeWorker(IServiceProvider services, ILogger<HistoryBlobPurgeWorker> logger)
    {
        _services = services;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await using var scope = _services.CreateAsyncScope();
                var blobs = scope.ServiceProvider.GetRequiredService<IHistoryBlobService>();
                var count = await blobs.PurgeExpiredAsync(stoppingToken);
                if (count > 0)
                    _logger.LogInformation("History segment purge removed {Count} rows", count);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogError(ex, "History segment purge failed");
            }
            await Task.Delay(Interval, stoppingToken);
        }
    }
}
