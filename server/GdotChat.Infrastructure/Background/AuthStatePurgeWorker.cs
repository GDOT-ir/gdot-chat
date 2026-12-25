using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Background;

/// <summary>
/// PERF-18 / PERF-23: periodically invokes <see cref="IAuthStatePurgeService"/> in a fresh DI scope to
/// remove expired <c>refresh_tokens</c>, <c>link_sessions</c>, and <c>auth_challenges</c> past their retention margins.
/// </summary>
public sealed class AuthStatePurgeWorker : BackgroundService
{
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly AuthStatePurgeOptions _options;
    private readonly ILogger<AuthStatePurgeWorker> _logger;
    private readonly Func<TimeSpan, CancellationToken, Task> _delay;

    [ActivatorUtilitiesConstructor]
    public AuthStatePurgeWorker(
        IServiceScopeFactory scopeFactory,
        IOptions<AuthStatePurgeOptions> options,
        ILogger<AuthStatePurgeWorker> logger)
        : this(scopeFactory, options, logger, Task.Delay)
    {
    }

    public AuthStatePurgeWorker(
        IServiceScopeFactory scopeFactory,
        IOptions<AuthStatePurgeOptions> options,
        ILogger<AuthStatePurgeWorker> logger,
        Func<TimeSpan, CancellationToken, Task> delay)
    {
        _scopeFactory = scopeFactory;
        _options = options.Value;
        _logger = logger;
        _delay = delay;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var interval = TimeSpan.FromMinutes(_options.EffectiveIntervalMinutes);

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await using var scope = _scopeFactory.CreateAsyncScope();
                var purge = scope.ServiceProvider.GetRequiredService<IAuthStatePurgeService>();
                await purge.PurgeExpiredAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Auth state purge failed");
            }

            try
            {
                await _delay(interval, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }
}
