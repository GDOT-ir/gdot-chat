using System.Buffers;
using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Federation;

public sealed record S2SHttpResult(
    bool IsSuccess,
    int StatusCode,
    string ResponseBody,
    string? ErrorMessage = null);

public sealed record S2SBinaryResult(
    bool IsSuccess,
    int StatusCode,
    byte[] Body,
    string? ContentType = null,
    IReadOnlyDictionary<string, string>? Headers = null,
    string? ErrorMessage = null);

public interface IFederationHttpClient
{
    Task<S2SHttpResult> SendSignedAsync(
        string targetPeerDomain,
        HttpMethod method,
        string pathAndQuery,
        string? jsonBody = null,
        string? idempotencyKey = null,
        CancellationToken ct = default);

    Task<S2SBinaryResult> SendSignedBinaryAsync(
        string targetPeerDomain,
        HttpMethod method,
        string pathAndQuery,
        IReadOnlyDictionary<string, string>? extraHeaders = null,
        long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
        CancellationToken ct = default);

    Task<S2SStreamResult> SendSignedStreamAsync(
        string targetPeerDomain,
        HttpMethod method,
        string pathAndQuery,
        IReadOnlyDictionary<string, string>? extraHeaders = null,
        long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
        CancellationToken ct = default);
}

public sealed class FederationHttpClient : IFederationHttpClient, IDisposable
{
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly IFederationPeerRegistry _peerRegistry;
    private readonly IFederationSigner _signer;
    private readonly IPeerCircuitBreaker _circuitBreaker;
    private readonly ILogger<FederationHttpClient> _logger;
    private readonly Func<FederationPeerConfig, HttpMessageHandler>? _customHandlerFactory;
    private readonly Func<string, CancellationToken, Task<System.Net.IPAddress[]>>? _dnsResolver;
    private readonly ConcurrentDictionary<string, HttpClient> _clients = new(StringComparer.Ordinal);

    public FederationHttpClient(
        IOptionsMonitor<FederationOptions> options,
        IFederationPeerRegistry peerRegistry,
        IFederationSigner signer,
        IPeerCircuitBreaker circuitBreaker,
        ILogger<FederationHttpClient> logger,
        Func<FederationPeerConfig, HttpMessageHandler>? customHandlerFactory = null,
        Func<string, CancellationToken, Task<System.Net.IPAddress[]>>? dnsResolver = null)
    {
        _options = options;
        _peerRegistry = peerRegistry;
        _signer = signer;
        _circuitBreaker = circuitBreaker;
        _logger = logger;
        _customHandlerFactory = customHandlerFactory;
        _dnsResolver = dnsResolver;
    }

    public async Task<S2SHttpResult> SendSignedAsync(
        string targetPeerDomain,
        HttpMethod method,
        string pathAndQuery,
        string? jsonBody = null,
        string? idempotencyKey = null,
        CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return new S2SHttpResult(false, 503, string.Empty, "Federation is disabled on this server.");

        if (!_signer.IsConfigured)
            return new S2SHttpResult(false, 500, string.Empty, "Federation signing key is not configured.");

        if (!FederationDomain.TryNormalize(targetPeerDomain, out var normalizedTarget))
            return new S2SHttpResult(false, 400, string.Empty, $"Invalid target peer domain '{targetPeerDomain}'.");

        var peer = _peerRegistry.GetEnabledPeer(normalizedTarget);
        if (peer is null)
            return new S2SHttpResult(false, 403, string.Empty, $"Peer '{normalizedTarget}' is not in the active allow-list.");

        if (_circuitBreaker.IsOpen(normalizedTarget))
            return new S2SHttpResult(false, 503, string.Empty, $"Circuit breaker is open for peer '{normalizedTarget}'.");

        if (!Uri.TryCreate(peer.BaseUrl?.TrimEnd('/'), UriKind.Absolute, out var baseUri))
            return new S2SHttpResult(false, 500, string.Empty, $"Peer '{normalizedTarget}' has an invalid BaseUrl.");

        try
        {
            // SEC-06: syntax-only check up front. With the real SocketsHttpHandler, DNS resolution +
            // IP validation happen exactly once inside ConnectCallback (no TOCTOU window). Custom test
            // handlers bypass ConnectCallback, so validate DNS/CIDRs here for them.
            SsrfGuard.ValidateUriSyntax(baseUri);
            if (_customHandlerFactory is not null)
                await SsrfGuard.ValidateUriAsync(baseUri, opts.AllowPrivateAddresses, peer.AllowedCidrs, _dnsResolver, ct);
        }
        catch (SsrfBlockedException ex)
        {
            _logger.LogWarning(ex, "SSRF guard blocked outbound federation request to {Peer}", normalizedTarget);
            return new S2SHttpResult(false, 403, string.Empty, ex.Message);
        }

        var normalizedPath = pathAndQuery.StartsWith('/') ? pathAndQuery : "/" + pathAndQuery;
        var fullUri = new Uri(baseUri, normalizedPath);
        var bodyBytes = string.IsNullOrEmpty(jsonBody) ? Array.Empty<byte>() : Encoding.UTF8.GetBytes(jsonBody);

        var signed = S2SRequestSigner.Sign(
            _signer,
            method.Method,
            normalizedPath,
            bodyBytes,
            opts.ServerDomain,
            normalizedTarget);

        using var req = new HttpRequestMessage(method, fullUri);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture));
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        if (!string.IsNullOrWhiteSpace(idempotencyKey))
            req.Headers.TryAddWithoutValidation(S2SHeaders.IdempotencyKey, idempotencyKey);

        if (bodyBytes.Length > 0)
        {
            req.Content = new ByteArrayContent(bodyBytes);
            req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
        }

        var client = GetOrCreateClient(normalizedTarget, peer);
        try
        {
            using var resp = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
            var code = (int)resp.StatusCode;
            // SEC-111: never buffer an unbounded peer response into RAM.
            var maxResponseBytes = opts.EffectiveMaxS2SResponseBodyBytes;
            string respBody;
            try
            {
                respBody = await ReadBoundedUtf8Async(resp.Content, maxResponseBytes, ct);
            }
            catch (S2SPayloadTooLargeException)
            {
                var tooLarge = $"Peer '{normalizedTarget}' returned a response larger than the S2S response limit ({maxResponseBytes} bytes).";
                _circuitBreaker.RecordFailure(normalizedTarget, tooLarge);
                _logger.LogWarning("Outbound S2S response from {Peer} {Path} exceeded {MaxBytes} bytes; rejected", normalizedTarget, normalizedPath, maxResponseBytes);
                return new S2SHttpResult(false, 413, string.Empty, tooLarge);
            }

            // Reject redirects explicitly (AllowAutoRedirect = false)
            if (code is >= 300 and < 400)
            {
                var err = $"Peer '{normalizedTarget}' attempted HTTP redirect ({code}), which is forbidden for S2S requests.";
                _circuitBreaker.RecordFailure(normalizedTarget, err);
                return new S2SHttpResult(false, code, respBody, err);
            }

            if (resp.IsSuccessStatusCode)
            {
                _circuitBreaker.RecordSuccess(normalizedTarget);
                return new S2SHttpResult(true, code, respBody);
            }

            if (code >= 500 || code == 429)
            {
                _circuitBreaker.RecordFailure(normalizedTarget, $"HTTP {code}");
            }

            return new S2SHttpResult(false, code, respBody, $"Peer returned HTTP {code}");
        }
        catch (Exception ex) when (TryUnwrapSsrfBlocked(ex, out var blocked))
        {
            // Policy rejection, not a transient peer outage: do NOT touch the circuit breaker.
            _logger.LogWarning(blocked, "SSRF guard blocked outbound federation request to {Peer} at connect time", normalizedTarget);
            return new S2SHttpResult(false, 403, string.Empty, blocked!.Message);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _circuitBreaker.RecordFailure(normalizedTarget, ex.Message);
            _logger.LogWarning(ex, "Outbound S2S request to {Peer} {Path} failed", normalizedTarget, normalizedPath);
            return new S2SHttpResult(false, 502, string.Empty, ex.Message);
        }
    }

    public async Task<S2SBinaryResult> SendSignedBinaryAsync(
        string targetPeerDomain,
        HttpMethod method,
        string pathAndQuery,
        IReadOnlyDictionary<string, string>? extraHeaders = null,
        long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
        CancellationToken ct = default)
    {
        await using var streamRes = await SendSignedStreamAsync(
            targetPeerDomain,
            method,
            pathAndQuery,
            extraHeaders,
            maxBytes,
            ct);

        if (!streamRes.IsSuccess || streamRes.Body is null)
            return new S2SBinaryResult(false, streamRes.StatusCode, Array.Empty<byte>(), ErrorMessage: streamRes.ErrorMessage);

        using var ms = new MemoryStream();
        var buffer = ArrayPool<byte>.Shared.Rent(64 * 1024);
        try
        {
            int read;
            while ((read = await streamRes.Body.ReadAsync(buffer.AsMemory(0, 64 * 1024), ct)) > 0)
            {
                ms.Write(buffer, 0, read);
            }
        }
        catch (S2SPayloadTooLargeException ex)
        {
            return new S2SBinaryResult(false, 413, Array.Empty<byte>(), ErrorMessage: ex.Message);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }

        return new S2SBinaryResult(
            true,
            streamRes.StatusCode,
            ms.ToArray(),
            streamRes.ContentType,
            streamRes.Headers);
    }

    public async Task<S2SStreamResult> SendSignedStreamAsync(
        string targetPeerDomain,
        HttpMethod method,
        string pathAndQuery,
        IReadOnlyDictionary<string, string>? extraHeaders = null,
        long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
        CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        var effectiveMaxBytes = maxBytes > 0 ? maxBytes : FederationOptions.DefaultMaxAttachmentProxyBytes;

        if (!opts.Enabled)
            return S2SStreamResult.Failure(503, "Federation is disabled.");

        if (!_signer.IsConfigured)
            return S2SStreamResult.Failure(500, "Federation signing key is not configured.");

        if (!FederationDomain.TryNormalize(targetPeerDomain, out var normalizedTarget))
            return S2SStreamResult.Failure(400, $"Invalid target peer domain '{targetPeerDomain}'.");

        var peer = _peerRegistry.GetEnabledPeer(normalizedTarget);
        if (peer is null)
            return S2SStreamResult.Failure(403, $"Peer '{normalizedTarget}' is not in the active allow-list.");

        if (_circuitBreaker.IsOpen(normalizedTarget))
            return S2SStreamResult.Failure(503, $"Circuit breaker is open for peer '{normalizedTarget}'.");

        if (!Uri.TryCreate(peer.BaseUrl?.TrimEnd('/'), UriKind.Absolute, out var baseUri))
            return S2SStreamResult.Failure(500, $"Peer '{normalizedTarget}' has an invalid BaseUrl.");

        try
        {
            // SEC-06: syntax-only check up front. With the real SocketsHttpHandler, DNS resolution +
            // IP validation happen exactly once inside ConnectCallback (no TOCTOU window). Custom test
            // handlers bypass ConnectCallback, so validate DNS/CIDRs here for them.
            SsrfGuard.ValidateUriSyntax(baseUri);
            if (_customHandlerFactory is not null)
                await SsrfGuard.ValidateUriAsync(baseUri, opts.AllowPrivateAddresses, peer.AllowedCidrs, _dnsResolver, ct);
        }
        catch (SsrfBlockedException ex)
        {
            _logger.LogWarning(ex, "SSRF guard blocked outbound federation stream request to {Peer}", normalizedTarget);
            return S2SStreamResult.Failure(403, ex.Message);
        }

        var normalizedPath = pathAndQuery.StartsWith('/') ? pathAndQuery : "/" + pathAndQuery;
        var fullUri = new Uri(baseUri, normalizedPath);
        var signed = S2SRequestSigner.Sign(
            _signer,
            method.Method,
            normalizedPath,
            Array.Empty<byte>(),
            opts.ServerDomain,
            normalizedTarget);

        using var req = new HttpRequestMessage(method, fullUri);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture));
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        if (extraHeaders is not null)
        {
            foreach (var (k, v) in extraHeaders)
                req.Headers.TryAddWithoutValidation(k, v);
        }

        var client = GetOrCreateClient(normalizedTarget, peer);
        HttpResponseMessage? resp = null;
        var ownershipTransferred = false;
        try
        {
            resp = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
            var code = (int)resp.StatusCode;

            if (code is >= 300 and < 400)
            {
                var err = $"Peer '{normalizedTarget}' attempted HTTP redirect ({code}), which is forbidden for S2S requests.";
                _circuitBreaker.RecordFailure(normalizedTarget, err);
                return S2SStreamResult.Failure(code, err);
            }

            if (!resp.IsSuccessStatusCode)
            {
                if (code >= 500 || code == 429)
                    _circuitBreaker.RecordFailure(normalizedTarget, $"HTTP {code}");

                return S2SStreamResult.Failure(code, $"Peer returned HTTP {code}");
            }

            if (resp.Content.Headers.ContentLength is { } declared && declared > effectiveMaxBytes)
            {
                return S2SStreamResult.Failure(413, $"Attachment exceeds max proxy limit ({effectiveMaxBytes} bytes).");
            }

            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var h in resp.Headers)
            {
                if (h.Key.StartsWith("X-Gdot-", StringComparison.OrdinalIgnoreCase))
                    headers[h.Key] = string.Join(",", h.Value);
            }

            var rawStream = await resp.Content.ReadAsStreamAsync(ct);
            var bounded = new BoundedReadStream(rawStream, effectiveMaxBytes);
            _circuitBreaker.RecordSuccess(normalizedTarget);

            var result = S2SStreamResult.Success(
                code,
                bounded,
                resp.Content.Headers.ContentLength,
                resp.Content.Headers.ContentType?.ToString() ?? "application/octet-stream",
                headers,
                resp);
            ownershipTransferred = true;
            return result;
        }
        catch (Exception ex) when (TryUnwrapSsrfBlocked(ex, out var blocked))
        {
            _logger.LogWarning(blocked, "SSRF guard blocked outbound federation stream request to {Peer} at connect time", normalizedTarget);
            return S2SStreamResult.Failure(403, blocked!.Message);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _circuitBreaker.RecordFailure(normalizedTarget, ex.Message);
            _logger.LogWarning(ex, "Outbound S2S stream request to {Peer} {Path} failed", normalizedTarget, normalizedPath);
            return S2SStreamResult.Failure(502, ex.Message);
        }
        finally
        {
            if (!ownershipTransferred)
                resp?.Dispose();
        }
    }

    /// <summary>
    /// SEC-111: reads a text/JSON S2S response body through <see cref="BoundedReadStream"/>, stopping as soon
    /// as the body exceeds <paramref name="maxBytes"/> (declared Content-Length or streamed/chunked bytes).
    /// </summary>
    private static async Task<string> ReadBoundedUtf8Async(HttpContent content, long maxBytes, CancellationToken ct)
    {
        if (content.Headers.ContentLength is { } declared && declared > maxBytes)
            throw new S2SPayloadTooLargeException(maxBytes);

        await using var raw = await content.ReadAsStreamAsync(ct);
        await using var bounded = new BoundedReadStream(raw, maxBytes);
        using var ms = new MemoryStream();
        var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
        try
        {
            int read;
            while ((read = await bounded.ReadAsync(buffer.AsMemory(0, 16 * 1024), ct)) > 0)
                ms.Write(buffer, 0, read);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }

        var bytes = ms.GetBuffer();
        var length = (int)ms.Length;
        var offset = length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
        return Encoding.UTF8.GetString(bytes, offset, length - offset);
    }

    private HttpClient GetOrCreateClient(string normalizedDomain, FederationPeerConfig peer)
    {
        return _clients.GetOrAdd(normalizedDomain, _ =>
        {
            HttpMessageHandler handler;
            if (_customHandlerFactory is not null)
            {
                handler = _customHandlerFactory(peer);
            }
            else
            {
                var socketsHandler = new SocketsHttpHandler
                {
                    AllowAutoRedirect = false,
                    PooledConnectionLifetime = TimeSpan.FromMinutes(5),
                    ConnectTimeout = TimeSpan.FromSeconds(10),
                };

                // SEC-06: single-resolution SSRF guard at TCP connect time (defeats DNS rebinding).
                // Providers are re-read per new connection, so config reloads apply without new HttpClient.
                socketsHandler.ConnectCallback = SsrfGuard.CreateConnectCallback(
                    () => _options.CurrentValue.AllowPrivateAddresses,
                    () => (_peerRegistry.GetEnabledPeer(normalizedDomain) ?? peer).AllowedCidrs,
                    _dnsResolver);

                var pins = (peer.CaPins ?? new List<string>())
                    .Where(p => !string.IsNullOrWhiteSpace(p))
                    .Select(p => p.Trim())
                    .ToHashSet(StringComparer.Ordinal);

                if (pins.Count > 0)
                {
                    socketsHandler.SslOptions.RemoteCertificateValidationCallback = (_, cert, chain, _) =>
                        ValidateSpkiPin(cert, chain, pins);
                }

                handler = socketsHandler;
            }

            return new HttpClient(handler, disposeHandler: true)
            {
                Timeout = TimeSpan.FromSeconds(15),
            };
        });
    }

    public static bool TryUnwrapSsrfBlocked(Exception ex, out SsrfBlockedException? blocked)
    {
        for (Exception? cur = ex; cur is not null; cur = cur.InnerException)
        {
            if (cur is SsrfBlockedException s)
            {
                blocked = s;
                return true;
            }
            if (cur is AggregateException agg)
            {
                foreach (var inner in agg.Flatten().InnerExceptions)
                {
                    if (TryUnwrapSsrfBlocked(inner, out blocked))
                        return true;
                }
            }
        }
        blocked = null;
        return false;
    }

    public static bool ValidateSpkiPin(X509Certificate? cert, X509Chain? chain, IReadOnlySet<string> allowedPins)
    {
        if (allowedPins.Count == 0) return true;

        if (chain is not null && chain.ChainElements.Count > 0)
        {
            foreach (var elem in chain.ChainElements)
            {
                var pin = ComputeSpkiSha256Base64(elem.Certificate);
                if (allowedPins.Contains(pin))
                    return true;
            }
        }

        if (cert is X509Certificate2 cert2)
        {
            return allowedPins.Contains(ComputeSpkiSha256Base64(cert2));
        }

        if (cert is not null)
        {
            using var wrapped = new X509Certificate2(cert);
            return allowedPins.Contains(ComputeSpkiSha256Base64(wrapped));
        }

        return false;
    }

    public static string ComputeSpkiSha256Base64(X509Certificate2 cert)
    {
        var spki = cert.PublicKey.ExportSubjectPublicKeyInfo();
        var hash = SHA256.HashData(spki);
        return Convert.ToBase64String(hash);
    }

    public void Dispose()
    {
        foreach (var client in _clients.Values)
            client.Dispose();
        _clients.Clear();
    }
}
