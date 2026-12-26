using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using GdotChat.Application.Transparency;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Services;

/// <summary>
/// Round 6 Part 6b / SEC-60: optional server-to-witness pull collector. Only runs when at least one
/// configured witness in Kt:Witnesses specifies a Url (zero outbound traffic by default).
/// Uses the hardened "kt-witness" HttpClient registered via AddSafeOutboundHttpClient (HTTPS-only,
/// no redirects, SsrfGuard connect callback, finite timeout) and enforces a 64 KiB streaming read cap.
/// </summary>
public sealed class KtWitnessCollectorService : BackgroundService
{
    public const int MaxResponseBytes = 64 * 1024; // 64 KiB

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

    public static async Task<string> FetchCosignatureJsonAsync(
        HttpClient client,
        string url,
        CancellationToken ct,
        int maxBytes = MaxResponseBytes)
    {
        ArgumentNullException.ThrowIfNull(client);
        ArgumentException.ThrowIfNullOrWhiteSpace(url);
        if (maxBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(maxBytes), "maxBytes must be positive.");

        using var response = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct);

        var statusCode = (int)response.StatusCode;
        if (statusCode is >= 300 and < 400)
        {
            throw new InvalidOperationException(
                $"KT witness returned redirect HTTP {statusCode}; redirects are not followed.");
        }

        if (!response.IsSuccessStatusCode)
        {
            throw new HttpRequestException(
                $"KT witness returned non-success HTTP {statusCode}.",
                null,
                response.StatusCode);
        }

        if (response.Content.Headers.ContentLength is long contentLength && contentLength > maxBytes)
        {
            throw new InvalidDataException(
                $"KT witness response Content-Length ({contentLength} bytes) exceeds maximum allowed {maxBytes} bytes.");
        }

        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        var buffer = new byte[Math.Min(8192, maxBytes + 1)];
        using var ms = new MemoryStream(capacity: Math.Min(4096, maxBytes));
        var totalRead = 0;

        while (true)
        {
            var remaining = maxBytes - totalRead;
            var toRead = Math.Min(buffer.Length, remaining + 1);
            var read = await stream.ReadAsync(buffer.AsMemory(0, toRead), ct);
            if (read == 0)
                break;

            totalRead += read;
            if (totalRead > maxBytes)
            {
                throw new InvalidDataException(
                    $"KT witness response body exceeds maximum allowed {maxBytes} bytes.");
            }

            ms.Write(buffer, 0, read);
        }

        return Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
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
                    var json = await FetchCosignatureJsonAsync(client, w.Url!, stoppingToken);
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
