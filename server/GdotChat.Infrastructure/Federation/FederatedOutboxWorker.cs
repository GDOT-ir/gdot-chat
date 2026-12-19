using GdotChat.Application.Options;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// Round 9: background worker that delivers queued <c>federated_outbox</c> items with
/// exponential backoff and dead-lettering. Complete no-op when <c>Federation:Enabled</c> is false.
/// </summary>
public sealed class FederatedOutboxWorker : BackgroundService
{
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly ILogger<FederatedOutboxWorker> _logger;

    public FederatedOutboxWorker(
        IServiceScopeFactory scopeFactory,
        IOptionsMonitor<FederationOptions> options,
        ILogger<FederatedOutboxWorker> logger)
    {
        _scopeFactory = scopeFactory;
        _options = options;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!_options.CurrentValue.Enabled)
        {
            _logger.LogDebug("FederatedOutboxWorker idle because Federation:Enabled is false.");
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await ProcessPendingBatchAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Unhandled error in FederatedOutboxWorker batch.");
            }

            var delayMs = Math.Clamp(_options.CurrentValue.OutboxPollIntervalMs, 250, 60_000);
            try
            {
                await Task.Delay(delayMs, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    public async Task<int> ProcessPendingBatchAsync(CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return 0;

        using var scope = _scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var httpClient = scope.ServiceProvider.GetRequiredService<IFederationHttpClient>();

        var now = DateTimeOffset.UtcNow;
        var dueItems = await db.FederatedOutbox
            .Where(o => o.Status == "pending" && o.NextAttemptAt <= now)
            .OrderBy(o => o.NextAttemptAt)
            .Take(25)
            .ToListAsync(ct);

        var processed = 0;
        foreach (var item in dueItems)
        {
            if (ct.IsCancellationRequested) break;
            processed++;

            if (item.ExpiresAt <= now)
            {
                item.Status = "dead_letter";
                item.LastError = "Outbox item expired before delivery.";
                continue;
            }

            var result = await httpClient.SendSignedAsync(
                item.TargetServerDomain,
                HttpMethod.Post,
                item.EndpointPath,
                item.PayloadJson,
                item.IdempotencyKey,
                ct);

            item.AttemptCount++;

            if (result.IsSuccess)
            {
                item.Status = "delivered";
                item.LastError = null;
            }
            else
            {
                var nonRetryable = result.StatusCode is 400 or 401 or 403 or 404 or 422;
                item.LastError = result.ErrorMessage ?? $"HTTP {result.StatusCode}";
                if (nonRetryable || item.AttemptCount >= Math.Max(1, opts.OutboxMaxAttempts))
                {
                    item.Status = "dead_letter";
                }
                else
                {
                    var backoffSec = Math.Min(3600, 5 * (int)Math.Pow(2, Math.Min(item.AttemptCount - 1, 10)));
                    item.NextAttemptAt = now.AddSeconds(backoffSec);
                }
            }
        }

        if (processed > 0)
            await db.SaveChangesAsync(ct);

        return processed;
    }
}
