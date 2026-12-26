using GdotChat.Infrastructure.Federation;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Infrastructure.Http;

/// <summary>
/// Shared outbound HTTP client registration helper (SEC-60).
/// Enforces:
///   - HTTPS-only scheme check before any TCP connection is opened
///   - AllowAutoRedirect = false (blocks redirect-based SSRF / downgrade)
///   - SsrfGuard.CreateConnectCallback at TCP connect time (defeats DNS rebinding)
///   - Explicit MaxResponseContentBufferSize cap and finite Timeout
/// </summary>
public sealed class OutboundHttpOptions
{
    public const long DefaultMaxResponseBytes = 1 * 1024 * 1024; // 1 MiB
    public const long HardMaxResponseBytes = 16 * 1024 * 1024;   // 16 MiB ceiling

    public long MaxResponseBytes { get; init; } = DefaultMaxResponseBytes;
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(15);
    public Func<bool> AllowPrivateAddresses { get; init; } = () => false;
    public Func<IReadOnlyList<string>?> AllowedCidrs { get; init; } = () => null;
    public Func<string, CancellationToken, Task<System.Net.IPAddress[]>>? DnsResolver { get; init; }
}

public sealed class HttpsOnlyDelegatingHandler : DelegatingHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (request.RequestUri is null || !string.Equals(request.RequestUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException(
                $"Outbound HTTP client rejected non-HTTPS URI '{request.RequestUri}'. Only HTTPS is allowed.");
        }
        return base.SendAsync(request, cancellationToken);
    }
}

public static class OutboundHttpClientExtensions
{
    public static IHttpClientBuilder AddSafeOutboundHttpClient(
        this IServiceCollection services,
        string name,
        OutboundHttpOptions? options = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        var opts = options ?? new OutboundHttpOptions();
        var maxBytes = Math.Clamp(opts.MaxResponseBytes, 1, OutboundHttpOptions.HardMaxResponseBytes);
        var timeout = opts.Timeout <= TimeSpan.Zero || opts.Timeout > TimeSpan.FromMinutes(2)
            ? TimeSpan.FromSeconds(15)
            : opts.Timeout;

        return services.AddHttpClient(name, client =>
            {
                client.MaxResponseContentBufferSize = maxBytes;
                client.Timeout = timeout;
            })
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
            {
                AllowAutoRedirect = false,
                PooledConnectionLifetime = TimeSpan.FromMinutes(5),
                ConnectTimeout = TimeSpan.FromSeconds(10),
                ConnectCallback = SsrfGuard.CreateConnectCallback(
                    opts.AllowPrivateAddresses,
                    opts.AllowedCidrs,
                    opts.DnsResolver),
            })
            .AddHttpMessageHandler(() => new HttpsOnlyDelegatingHandler());
    }
}

