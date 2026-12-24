using GdotChat.Application.Interfaces;
using GdotChat.Application.Services;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace GdotChat.Infrastructure.Background;

/// <summary>
/// SEC-25: periodically drains due <c>pending_object_deletions</c> outbox rows with
/// exponential backoff so transient RustFS/MinIO outages or process crashes never leak objects.
/// </summary>
public sealed class PendingObjectDeletionWorker : BackgroundService
{
    public static readonly TimeSpan Interval = TimeSpan.FromMinutes(1);
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly ILogger<PendingObjectDeletionWorker> _logger;

    public PendingObjectDeletionWorker(
        IServiceScopeFactory scopeFactory,
        ILogger<PendingObjectDeletionWorker> logger)
    {
        _scopeFactory = scopeFactory;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await using var scope = _scopeFactory.CreateAsyncScope();
                var processor = scope.ServiceProvider.GetRequiredService<IPendingObjectDeletionProcessor>();
                var result = await processor.ProcessDueBatchAsync(
                    PendingObjectDeletionProcessor.DefaultBatchSize,
                    stoppingToken);
                if (result.Deleted > 0 || result.Failed > 0)
                {
                    _logger.LogInformation(
                        "Pending object deletion sweep completed: deleted={Deleted}, failed={Failed}",
                        result.Deleted,
                        result.Failed);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Pending object deletion sweep failed");
            }

            try
            {
                await Task.Delay(Interval, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }
}
