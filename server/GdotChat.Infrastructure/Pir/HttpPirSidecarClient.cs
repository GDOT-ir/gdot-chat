using System.Net;
using System.Net.Http.Headers;
using System.Net.Http;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text.Json;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Pir;

/// <summary>
/// Talks to the locked-down gdot-pir-server Rust sidecar over a local Unix domain socket (production container)
/// or loopback HTTP (local development/tests).
/// </summary>
public sealed class HttpPirSidecarClient : IPirSidecarClient
{
    private static readonly JsonSerializerOptions SnakeJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        PropertyNameCaseInsensitive = true,
    };

    public const string HttpClientName = "pir-sidecar";

    /// <summary>Upper bound for any sidecar response body (board of up to 100k slots x 32 B, PIR answers, metadata).</summary>
    public const int MaxResponseBytes = 4 * 1024 * 1024;

    private readonly HttpClient _http;

    /// <summary>
    /// Uses the named client registered through OutboundHttpClientExtensions.AddSafeOutboundHttpClient
    /// (response buffer cap, finite timeout, no redirects). The sidecar itself is reached only over the
    /// local Unix domain socket or a loopback address; see <see cref="CreateLocalOnlyHandler"/>.
    /// </summary>
    public HttpPirSidecarClient(IHttpClientFactory httpClientFactory, IOptions<PirStatusOptions> options)
    {
        var opts = options.Value;
        _http = httpClientFactory.CreateClient(HttpClientName);
        _http.BaseAddress = BuildBaseAddress(opts);
        _http.Timeout = TimeSpan.FromSeconds(Math.Clamp(opts.TimeoutSeconds, 1, 30));
    }

    /// <summary>
    /// The PIR sidecar speaks plain HTTP over a Unix domain socket (production, network_mode: none) or
    /// loopback TCP (local development). The request URI uses the https scheme so the sanctioned client's
    /// HTTPS-only handler accepts it; the transport underneath is always the local socket / loopback.
    /// Any non-loopback BaseUrl is refused before a connection is opened.
    /// </summary>
    public static SocketsHttpHandler CreateLocalOnlyHandler(PirStatusOptions opts)
    {
        var handler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(2),
            ConnectTimeout = TimeSpan.FromSeconds(Math.Clamp(opts.TimeoutSeconds, 1, 30)),
        };

        if (!string.IsNullOrWhiteSpace(opts.SocketPath))
        {
            var sockPath = opts.SocketPath;
            handler.ConnectCallback = async (_, ct) =>
            {
                var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                try
                {
                    await socket.ConnectAsync(new UnixDomainSocketEndPoint(sockPath), ct).ConfigureAwait(false);
                    return new NetworkStream(socket, ownsSocket: true);
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            };
            return handler;
        }

        var target = ParseLoopbackBaseUrl(opts.BaseUrl);
        handler.ConnectCallback = async (_, ct) =>
        {
            var addresses = IPAddress.IsLoopback(target.Address)
                ? [target.Address]
                : await Dns.GetHostAddressesAsync(target.Host, ct).ConfigureAwait(false);
            if (addresses.Length == 0 || addresses.Any(a => !IPAddress.IsLoopback(a)))
                throw new HttpRequestException("PIR sidecar BaseUrl must resolve to a loopback address.");
            var socket = new Socket(addresses[0].AddressFamily, SocketType.Stream, ProtocolType.Tcp);
            try
            {
                await socket.ConnectAsync(new IPEndPoint(addresses[0], target.Port), ct).ConfigureAwait(false);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        };
        return handler;
    }

    private readonly record struct LoopbackTarget(string Host, IPAddress Address, int Port);

    private static LoopbackTarget ParseLoopbackBaseUrl(string baseUrl)
    {
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri))
            throw new InvalidOperationException($"PirStatus:BaseUrl '{baseUrl}' is not an absolute URI.");
        var host = uri.Host.Trim('[', ']');
        IPAddress address;
        if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase))
            address = IPAddress.Loopback;
        else if (!IPAddress.TryParse(host, out address!) || !IPAddress.IsLoopback(address))
            throw new InvalidOperationException($"PirStatus:BaseUrl '{baseUrl}' must point at a loopback address (or configure PirStatus:SocketPath).");
        return new LoopbackTarget(host, address, uri.Port);
    }

    private static Uri BuildBaseAddress(PirStatusOptions opts)
    {
        if (!string.IsNullOrWhiteSpace(opts.SocketPath))
            return new Uri("https://localhost/");
        var target = ParseLoopbackBaseUrl(opts.BaseUrl);
        return new Uri($"https://{new Uri(opts.BaseUrl).Authority}/");
    }

    private static async Task<byte[]> ReadBoundedAsync(HttpContent content, CancellationToken ct)
    {
        if (content.Headers.ContentLength is long declared && declared > MaxResponseBytes)
            throw new PirSidecarUnavailableException("PIR sidecar response exceeds the maximum allowed size.");
        await using var stream = await content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        using var ms = new MemoryStream();
        var buffer = new byte[16 * 1024];
        while (true)
        {
            var read = await stream.ReadAsync(buffer, ct).ConfigureAwait(false);
            if (read == 0) break;
            if (ms.Length + read > MaxResponseBytes)
                throw new PirSidecarUnavailableException("PIR sidecar response exceeds the maximum allowed size.");
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }

    public async Task<PirSidecarMeta> GetMetaAsync(CancellationToken ct = default)
    {
        try
        {
            using var resp = await _http.GetAsync("v1/pir/meta", ct).ConfigureAwait(false);
            resp.EnsureSuccessStatusCode();
            var meta = await resp.Content.ReadFromJsonAsync<PirSidecarMeta>(SnakeJson, ct).ConfigureAwait(false);
            return meta ?? throw new PirSidecarUnavailableException("Empty PIR metadata response.");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or SocketException)
        {
            throw new PirSidecarUnavailableException("PIR sidecar is unavailable.", ex);
        }
    }

    public async Task PutSlotAsync(int slotIndex, ReadOnlyMemory<byte> encryptedSlot64, CancellationToken ct = default)
    {
        try
        {
            using var content = new ReadOnlyMemoryContent(encryptedSlot64);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            using var resp = await _http.PutAsync($"v1/pir/slots/{slotIndex}", content, ct).ConfigureAwait(false);
            resp.EnsureSuccessStatusCode();
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or SocketException)
        {
            throw new PirSidecarUnavailableException("PIR sidecar is unavailable.", ex);
        }
    }

    public async Task DeleteSlotAsync(int slotIndex, CancellationToken ct = default)
    {
        try
        {
            using var resp = await _http.DeleteAsync($"v1/pir/slots/{slotIndex}", ct).ConfigureAwait(false);
            resp.EnsureSuccessStatusCode();
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or SocketException)
        {
            throw new PirSidecarUnavailableException("PIR sidecar is unavailable.", ex);
        }
    }

    public async Task<byte[]> QueryAsync(ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default)
    {
        try
        {
            using var content = new ReadOnlyMemoryContent(queryBytes);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            using var resp = await _http.PostAsync("v1/pir/query", content, ct).ConfigureAwait(false);
            if (resp.StatusCode == HttpStatusCode.BadRequest)
            {
                throw new ArgumentException("Malformed PIR query.");
            }
            resp.EnsureSuccessStatusCode();
            return await ReadBoundedAsync(resp.Content, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or SocketException)
        {
            throw new PirSidecarUnavailableException("PIR sidecar is unavailable.", ex);
        }
    }

    public async Task<byte[]> GetBoardAsync(CancellationToken ct = default)
    {
        try
        {
            using var resp = await _http.GetAsync("v1/pir/board", ct).ConfigureAwait(false);
            if (resp.StatusCode == HttpStatusCode.Conflict)
            {
                throw new PirBoardDisabledException("Full board disabled at this server size; use /v1/status/query.");
            }
            resp.EnsureSuccessStatusCode();
            return await ReadBoundedAsync(resp.Content, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or SocketException)
        {
            throw new PirSidecarUnavailableException("PIR sidecar is unavailable.", ex);
        }
    }

        public async Task RegisterSessionKeyAsync(string sessionId, ReadOnlyMemory<byte> yBodyBytes, CancellationToken ct = default)
    {
        try
        {
            using var content = new ReadOnlyMemoryContent(yBodyBytes);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            using var res = await _http.PutAsync($"/v1/pir/sessions/{Uri.EscapeDataString(sessionId)}", content, ct).ConfigureAwait(false);
            if (res.StatusCode == HttpStatusCode.BadRequest)
                throw new ArgumentException("Invalid session packing key");
            res.EnsureSuccessStatusCode();
        }
        catch (ArgumentException) { throw; }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or SocketException)
        {
            throw new PirSidecarUnavailableException("PIR sidecar unreachable", ex);
        }
    }

    public async Task EvictSessionKeyAsync(string sessionId, CancellationToken ct = default)
    {
        try
        {
            using var res = await _http.DeleteAsync($"/v1/pir/sessions/{Uri.EscapeDataString(sessionId)}", ct).ConfigureAwait(false);
            res.EnsureSuccessStatusCode();
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or SocketException)
        {
            throw new PirSidecarUnavailableException("PIR sidecar unreachable", ex);
        }
    }

    public async Task<byte[]> QueryRegisteredAsync(string sessionId, ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default)
    {
        try
        {
            using var content = new ReadOnlyMemoryContent(queryBytes);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            using var res = await _http.PostAsync($"/v1/pir/query/{Uri.EscapeDataString(sessionId)}", content, ct).ConfigureAwait(false);
            if (res.StatusCode == HttpStatusCode.NotFound)
                throw new PirSessionKeyMissingException("Session packing key not registered or expired");
            if (res.StatusCode == HttpStatusCode.BadRequest)
                throw new ArgumentException("Malformed PIR query");
            res.EnsureSuccessStatusCode();
            return await ReadBoundedAsync(res.Content, ct).ConfigureAwait(false);
        }
        catch (PirSessionKeyMissingException) { throw; }
        catch (ArgumentException) { throw; }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or SocketException)
        {
            throw new PirSidecarUnavailableException("PIR sidecar unreachable", ex);
        }
    }

}
