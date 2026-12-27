using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Federation;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Federation;

/// <summary>
/// SEC-111: FederationHttpClient.SendSignedAsync must cap the peer response body (BoundedReadStream)
/// instead of buffering an unbounded body into RAM. Each test uses its own random peer and payloads.
/// </summary>
public sealed class FederationResponseCapSec111Tests
{
    private const int Cap = 4096;

    private sealed class MutableOptionsMonitor<T>(T value) : IOptionsMonitor<T>
    {
        public T CurrentValue { get; set; } = value;
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    /// <summary>Counts how many bytes the client actually pulled from the peer body.</summary>
    private sealed class CountingStream(long totalBytes, byte fill) : Stream
    {
        public long BytesRead { get; private set; }
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
        public override int Read(Span<byte> buffer)
        {
            var n = (int)Math.Min(buffer.Length, totalBytes - BytesRead);
            if (n <= 0) return 0;
            buffer[..n].Fill(fill);
            BytesRead += n;
            return n;
        }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            ValueTask.FromResult(Read(buffer.Span));
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            Task.FromResult(Read(buffer.AsSpan(offset, count)));
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    private sealed class StreamContentNoLength(Stream stream, long? declaredLength) : HttpContent
    {
        public StreamContentNoLength Init()
        {
            Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
            if (declaredLength.HasValue) Headers.ContentLength = declaredLength.Value;
            return this;
        }
        protected override Task<Stream> CreateContentReadStreamAsync() => Task.FromResult(stream);
        protected override Task SerializeToStreamAsync(Stream s, System.Net.TransportContext? context) => stream.CopyToAsync(s);
        protected override bool TryComputeLength(out long length)
        {
            length = declaredLength ?? 0;
            return declaredLength.HasValue;
        }
        protected override void Dispose(bool disposing)
        {
            if (disposing) stream.Dispose();
            base.Dispose(disposing);
        }
    }

    private sealed class StubHandler(Func<HttpResponseMessage> factory) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(factory());
    }

    private static (FederationHttpClient Client, PeerCircuitBreaker Breaker, string Peer) Create(Func<HttpResponseMessage> response)
    {
        var suffix = Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant();
        var peer = $"peer-{suffix}.sec111.test";
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = $"home-{suffix}.sec111.test",
            AllowPrivateAddresses = true,
            MaxS2SResponseBodyBytes = Cap,
            Peers = new List<FederationPeerConfig>
            {
                new()
                {
                    Domain = peer,
                    BaseUrl = "http://127.0.0.1:5998",
                    PublicKeyBase64 = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)),
                    Enabled = true,
                },
            },
        };
        var monitor = new MutableOptionsMonitor<FederationOptions>(opts);
        var breaker = new PeerCircuitBreaker();
        var client = new FederationHttpClient(
            monitor,
            new FederationPeerRegistry(monitor),
            new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32)),
            breaker,
            NullLogger<FederationHttpClient>.Instance,
            _ => new StubHandler(response));
        return (client, breaker, peer);
    }

    private static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    [Fact]
    public async Task NormalJsonResponse_Succeeds_AndBodyIsReturnedVerbatim()
    {
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(8));
        var body = "response-" + token;
        var (client, _, peer) = Create(() => Json(body));
        using var _c = client;

        var res = await client.SendSignedAsync(peer, HttpMethod.Get, "/v1/s2s/users/x");

        Assert.True(res.IsSuccess);
        Assert.Equal(200, res.StatusCode);
        Assert.Equal(body, res.ResponseBody);
    }

    [Fact]
    public async Task BodyExactlyAtCap_Succeeds()
    {
        var body = new string('a', Cap);
        var (client, _, peer) = Create(() => Json(body));
        using var _c = client;

        var res = await client.SendSignedAsync(peer, HttpMethod.Get, "/v1/s2s/users/x");

        Assert.True(res.IsSuccess);
        Assert.Equal(Cap, res.ResponseBody.Length);
    }

    [Fact]
    public async Task ErrorResponseBody_WithinCap_IsStillReturned()
    {
        var (client, _, peer) = Create(() => Json("{\"error\":\"GROUP_NOT_SYNCED\"}", HttpStatusCode.Conflict));
        using var _c = client;

        var res = await client.SendSignedAsync(peer, HttpMethod.Get, "/v1/s2s/groups/x/ops");

        Assert.False(res.IsSuccess);
        Assert.Equal(409, res.StatusCode);
        Assert.Contains("GROUP_NOT_SYNCED", res.ResponseBody, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OversizedDeclaredContentLength_IsRejected_WithoutReadingBody()
    {
        var stream = new CountingStream(totalBytes: 64L * 1024 * 1024, fill: (byte)'x');
        var (client, breaker, peer) = Create(() => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContentNoLength(stream, declaredLength: 64L * 1024 * 1024).Init(),
        });
        using var _c = client;

        var res = await client.SendSignedAsync(peer, HttpMethod.Get, "/v1/s2s/users/x");

        Assert.False(res.IsSuccess);
        Assert.Equal(413, res.StatusCode);
        Assert.Equal(string.Empty, res.ResponseBody);
        Assert.Contains("response limit", res.ErrorMessage ?? string.Empty, StringComparison.Ordinal);
        Assert.Equal(0, stream.BytesRead);
        Assert.True(breaker.GetSnapshot(peer).ConsecutiveFailures >= 1);
    }

    [Fact]
    public async Task OversizedChunkedBody_WithoutContentLength_IsRejected_WithoutFullBuffering()
    {
        const long total = 64L * 1024 * 1024;
        var stream = new CountingStream(totalBytes: total, fill: (byte)'y');
        var (client, _, peer) = Create(() => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContentNoLength(stream, declaredLength: null).Init(),
        });
        using var _c = client;

        var res = await client.SendSignedAsync(peer, HttpMethod.Get, "/v1/s2s/users/x");

        Assert.False(res.IsSuccess);
        Assert.Equal(413, res.StatusCode);
        Assert.Equal(string.Empty, res.ResponseBody);
        // Stops right after the first byte past the cap, never drains the 64 MiB body.
        Assert.True(stream.BytesRead <= Cap + 16 * 1024 + 1, $"read {stream.BytesRead} bytes");
        Assert.True(stream.BytesRead > Cap, $"read {stream.BytesRead} bytes");
    }

    [Fact]
    public void DefaultResponseCap_FitsLargestLegitimateDeviceListPage()
    {
        // 64 signed device lists x 64 KiB, base64-encoded, must fit under the default cap.
        const long worstCaseDeviceListPage = 64L * ((GdotChat.Application.Identity.DeviceListCodec.MaxBodyBytes + 2) / 3 * 4);
        Assert.True(new FederationOptions().EffectiveMaxS2SResponseBodyBytes > worstCaseDeviceListPage);
    }
}
