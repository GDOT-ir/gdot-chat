using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using GdotChat.Application.Transparency;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Services;

/// <summary>
/// Round 6 Part 6b: optional server-to-witness pull collector. Only runs when at least one
/// configured witness in Kt:Witnesses specifies a Url (zero outbound traffic by default).
/// </summary>
public sealed class KtWitnessCollectorService : BackgroundService
{
    private static readonly JsonSerializerOptions JsonOpts = new() { PropertyNameCaseInsensitive = true };

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly KtOptions _options;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ILogger<KtWitnessCollectorService> _logger;

    public KtWitnessCollectorService(
        IServiceScopeFactory scopeFactory,
        IOptions<KtOptions> options,
        IHttpClientFactory httpClientFactory,
        ILogger<KtWitnessCollectorService> logger)
    {
        _scopeFactory = scopeFactory;
        _options = options.Value;
        _httpClientFactory = httpClientFactory;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var pullWitnesses = _options.Witnesses
            .Where(w => !string.IsNullOrWhiteSpace(w.Id) && !string.IsNullOrWhiteSpace(w.Url))
            .ToList();
        if (pullWitnesses.Count == 0)
            return;

        var interval = TimeSpan.FromSeconds(Math.Clamp(_options.WitnessPollIntervalSeconds, 10, 86400));
        while (!stoppingToken.IsCancellationRequested)
        {
            foreach (var w in pullWitnesses)
            {
                try
                {
                    using var client = _httpClientFactory.CreateClient("kt-witness");
                    client.Timeout = TimeSpan.FromSeconds(10);
                    var json = await client.GetStringAsync(w.Url, stoppingToken);
                    var req = JsonSerializer.Deserialize<SubmitKtCosignatureRequest>(json, JsonOpts);
                    if (req is null) continue;
                    using var scope = _scopeFactory.CreateScope();
                    var kt = scope.ServiceProvider.GetRequiredService<IKtService>();
                    await kt.SubmitCosignatureAsync(req, stoppingToken);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "Failed to collect KT cosignature from witness {WitnessId}", w.Id);
                }
            }

            try
            {
                await Task.Delay(interval, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }
}
