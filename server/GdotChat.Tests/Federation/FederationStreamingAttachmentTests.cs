using System.Net;
using System.Net.Http.Headers;
using System.Security.Claims;
using System.Security.Cryptography;
using GdotChat.Api.Controllers;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

/// <summary>
/// PERF-02 Option 2 tests: BoundedReadStream, FederationHttpClient.SendSignedStreamAsync,
/// and FederationProxyController.DownloadAttachmentAsync streaming + MaxAttachmentProxyBytes wiring.
/// </summary>
public sealed class FederationStreamingAttachmentTests
{
    private sealed class MutableOptionsMonitor<T> : IOptionsMonitor<T>
    {
        public MutableOptionsMonitor(T current) => CurrentValue = current;
        public T CurrentValue { get; set; }
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    private sealed class TrackingStream : Stream
    {
        private readonly byte[] _data;
        private readonly int _chunkSize;
        private int _pos;

        public bool WasRead { get; private set; }
        public bool IsDisposed { get; private set; }
        public long TotalBytesServed { get; private set; }

        public TrackingStream(byte[] data, int chunkSize = 1024)
        {
            _data = data;
            _chunkSize = chunkSize;
        }

        public override bool CanRead => !IsDisposed;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

        public override int Read(byte[] buffer, int offset, int count)
        {
            WasRead = true;
            if (_pos >= _data.Length) return 0;
            var n = Math.Min(Math.Min(count, _chunkSize), _data.Length - _pos);
            Buffer.BlockCopy(_data, _pos, buffer, offset, n);
            _pos += n;
            TotalBytesServed += n;
            return n;
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            WasRead = true;
            if (_pos >= _data.Length) return ValueTask.FromResult(0);
            var n = Math.Min(Math.Min(buffer.Length, _chunkSize), _data.Length - _pos);
            _data.AsSpan(_pos, n).CopyTo(buffer.Span);
            _pos += n;
            TotalBytesServed += n;
            return ValueTask.FromResult(n);
        }

        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            IsDisposed = true;
            base.Dispose(disposing);
        }

        public override ValueTask DisposeAsync()
        {
            IsDisposed = true;
            return ValueTask.CompletedTask;
        }
    }

    private sealed class TrackingHttpContent : HttpContent
    {
        private readonly TrackingStream _stream;
        private readonly long? _declaredLength;

        public TrackingHttpContent(TrackingStream stream, long? declaredLength, string contentType = "application/octet-stream")
        {
            _stream = stream;
            _declaredLength = declaredLength;
            Headers.ContentType = new MediaTypeHeaderValue(contentType);
            if (declaredLength.HasValue)
                Headers.ContentLength = declaredLength.Value;
        }

        protected override Task<Stream> CreateContentReadStreamAsync() => Task.FromResult<Stream>(_stream);

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            _stream.CopyToAsync(stream);

        // Disposing the HttpResponseMessage disposes its content; propagate so tests can observe it.
        protected override void Dispose(bool disposing)
        {
            if (disposing)
                _stream.Dispose();
            base.Dispose(disposing);
        }

        protected override bool TryComputeLength(out long length)
        {
            if (_declaredLength.HasValue)
            {
                length = _declaredLength.Value;
                return true;
            }
            length = 0;
            return false;
        }
    }

    private sealed class StubMessageHandler : HttpMessageHandler
    {
        private readonly Func<HttpRequestMessage, HttpResponseMessage> _factory;
        public StubMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> factory) => _factory = factory;

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(_factory(request));
    }

    private static (FederationHttpClient Client, PeerCircuitBreaker Breaker, Ed25519FederationSigner Signer) CreateHttpClient(
        Func<HttpRequestMessage, HttpResponseMessage> handlerFactory,
        bool allowPrivate = true,
        string baseUrl = "http://127.0.0.1:5999",
        List<string>? allowedCidrs = null)
    {
        var signer = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "home.local",
            AllowPrivateAddresses = allowPrivate,
            CircuitBreakerFailureThreshold = 2,
            CircuitBreakerOpenSeconds = 60,
            Peers = new List<FederationPeerConfig>
            {
                new()
                {
                    Domain = "peer.local",
                    BaseUrl = baseUrl,
                    PublicKeyBase64 = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)),
                    Enabled = true,
                    AllowedCidrs = allowedCidrs ?? new List<string>(),
                },
            },
        };
        var monitor = new MutableOptionsMonitor<FederationOptions>(opts);
        var registry = new FederationPeerRegistry(monitor);
        var breaker = new PeerCircuitBreaker(opts.CircuitBreakerFailureThreshold, TimeSpan.FromSeconds(opts.CircuitBreakerOpenSeconds));
        var client = new FederationHttpClient(
            monitor,
            registry,
            signer,
            breaker,
            NullLogger<FederationHttpClient>.Instance,
            _ => new StubMessageHandler(handlerFactory));
        return (client, breaker, signer);
    }

    // -------------------------------------------------------------------------
    // 1. BoundedReadStream unit tests
    // -------------------------------------------------------------------------

    [Fact]
    public async Task BoundedReadStream_ExactMaxBytes_SucceedsAcrossMemoryAndByteArrayReads()
    {
        var payload = RandomNumberGenerator.GetBytes(500);

        // Memory<byte> ReadAsync
        using (var inner1 = new TrackingStream(payload, chunkSize: 137))
        await using (var bounded1 = new BoundedReadStream(inner1, maxBytes: 500))
        {
            using var ms = new MemoryStream();
            var buf = new byte[256];
            int n;
            while ((n = await bounded1.ReadAsync(buf.AsMemory())) > 0)
                ms.Write(buf, 0, n);

            Assert.Equal(payload, ms.ToArray());
            Assert.Equal(500, bounded1.TotalRead);
        }

        // byte[] ReadAsync(byte[], int, int, CancellationToken)
        using (var inner2 = new TrackingStream(payload, chunkSize: 97))
        await using (var bounded2 = new BoundedReadStream(inner2, maxBytes: 500))
        {
            using var ms = new MemoryStream();
            var buf = new byte[200];
            int n;
            while ((n = await bounded2.ReadAsync(buf, 0, buf.Length, CancellationToken.None)) > 0)
                ms.Write(buf, 0, n);

            Assert.Equal(payload, ms.ToArray());
            Assert.Equal(500, bounded2.TotalRead);
        }
    }

    [Fact]
    public async Task BoundedReadStream_ExceedingByOneByte_ThrowsWithoutReturningOverflowBytes()
    {
        var payload = RandomNumberGenerator.GetBytes(501);
        using var inner = new TrackingStream(payload, chunkSize: 1024);
        await using var bounded = new BoundedReadStream(inner, maxBytes: 500);

        var buf = new byte[1024];
        var ex = await Assert.ThrowsAsync<S2SPayloadTooLargeException>(async () =>
        {
            while (await bounded.ReadAsync(buf.AsMemory()) > 0) { }
        });
        Assert.Equal(500, ex.MaxBytes);

        // Also test ReadAsync(byte[], ...) when overflow occurs on the second read after exact boundary
        using var inner2 = new TrackingStream(payload, chunkSize: 500);
        await using var bounded2 = new BoundedReadStream(inner2, maxBytes: 500);
        var firstRead = await bounded2.ReadAsync(buf, 0, 500, CancellationToken.None);
        Assert.Equal(500, firstRead);

        var ex2 = await Assert.ThrowsAsync<S2SPayloadTooLargeException>(
            () => bounded2.ReadAsync(buf, 0, 64, CancellationToken.None));
        Assert.Equal(500, ex2.MaxBytes);
    }

    [Fact]
    public async Task BoundedReadStream_Dispose_DisposesInnerStream()
    {
        var inner1 = new TrackingStream(new byte[] { 1, 2, 3 });
        var bounded1 = new BoundedReadStream(inner1, 10);
        bounded1.Dispose();
        Assert.True(inner1.IsDisposed);

        var inner2 = new TrackingStream(new byte[] { 1, 2, 3 });
        var bounded2 = new BoundedReadStream(inner2, 10);
        await bounded2.DisposeAsync();
        Assert.True(inner2.IsDisposed);
    }

    // -------------------------------------------------------------------------
    // 2. FederationHttpClient.SendSignedStreamAsync tests
    // -------------------------------------------------------------------------

    [Fact]
    public async Task SendSignedStreamAsync_DeclaredContentLengthExceedsMax_Returns413WithoutReadingBodyAndDisposes()
    {
        var tracking = new TrackingStream(RandomNumberGenerator.GetBytes(4096));
        var (client, _, signer) = CreateHttpClient(_ =>
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new TrackingHttpContent(tracking, declaredLength: 4096),
            });
        using var _c = client;
        using var _s = signer;

        await using var res = await client.SendSignedStreamAsync("peer.local", HttpMethod.Get, "/v1/s2s/attachments/abc", maxBytes: 1024);

        Assert.False(res.IsSuccess);
        Assert.Equal(413, res.StatusCode);
        Assert.Null(res.Body);
        Assert.False(tracking.WasRead);
        Assert.True(tracking.IsDisposed);
    }

    [Fact]
    public async Task SendSignedStreamAsync_ChunkedWithinLimit_StreamsPayloadForwardsHeadersAndRecordsSuccess()
    {
        var payload = RandomNumberGenerator.GetBytes(128 * 1024 + 37);
        var tracking = new TrackingStream(payload, chunkSize: 16 * 1024);
        var (client, breaker, signer) = CreateHttpClient(_ =>
        {
            var resp = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new TrackingHttpContent(tracking, declaredLength: null, contentType: "application/octet-stream"),
            };
            resp.Headers.TryAddWithoutValidation("X-Gdot-Chunk-Count", "3");
            return resp;
        });
        using var _c = client;
        using var _s = signer;

        byte[] downloaded;
        await using (var res = await client.SendSignedStreamAsync("peer.local", HttpMethod.Get, "/v1/s2s/attachments/abc", maxBytes: 256 * 1024))
        {
            Assert.True(res.IsSuccess);
            Assert.Equal(200, res.StatusCode);
            Assert.Null(res.ContentLength);
            Assert.Equal("application/octet-stream", res.ContentType);
            Assert.NotNull(res.Headers);
            Assert.Equal("3", res.Headers!["X-Gdot-Chunk-Count"]);
            Assert.NotNull(res.Body);

            using var ms = new MemoryStream();
            await res.Body!.CopyToAsync(ms);
            downloaded = ms.ToArray();
        }

        Assert.Equal(payload, downloaded);
        Assert.True(tracking.IsDisposed);
        Assert.False(breaker.IsOpen("peer.local"));
    }

    [Fact]
    public async Task SendSignedStreamAsync_ChunkedExceedingMax_ThrowsMidStreamWithoutBufferingWholePayload()
    {
        // Upstream has 1 MiB, cap is 10 KiB. Stream must abort right at ~10 KiB + 1 byte.
        var payload = RandomNumberGenerator.GetBytes(1024 * 1024);
        var tracking = new TrackingStream(payload, chunkSize: 4096);
        var (client, _, signer) = CreateHttpClient(_ =>
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new TrackingHttpContent(tracking, declaredLength: null),
            });
        using var _c = client;
        using var _s = signer;

        const long cap = 10 * 1024;
        await using (var res = await client.SendSignedStreamAsync("peer.local", HttpMethod.Get, "/v1/s2s/attachments/big", maxBytes: cap))
        {
            Assert.True(res.IsSuccess);
            var buf = new byte[4096];
            var ex = await Assert.ThrowsAsync<S2SPayloadTooLargeException>(async () =>
            {
                while (await res.Body!.ReadAsync(buf.AsMemory()) > 0) { }
            });
            Assert.Equal(cap, ex.MaxBytes);
        }

        // Must never have read the whole 1 MiB upstream payload
        Assert.True(tracking.TotalBytesServed <= cap + 4096, $"Expected bounded read, got {tracking.TotalBytesServed}");
        Assert.True(tracking.IsDisposed);
    }

    [Fact]
    public async Task SendSignedStreamAsync_Non2xxErrors_DoNotReadBody_DisposeImmediately_AndTripBreakerOnlyOn5xx()
    {
        var body404 = new TrackingStream(RandomNumberGenerator.GetBytes(8192));
        var (client404, breaker404, signer404) = CreateHttpClient(_ =>
            new HttpResponseMessage(HttpStatusCode.NotFound)
            {
                Content = new TrackingHttpContent(body404, declaredLength: 8192),
            });
        using var _c1 = client404;
        using var _s1 = signer404;

        for (var i = 0; i < 3; i++)
        {
            await using var r = await client404.SendSignedStreamAsync("peer.local", HttpMethod.Get, "/v1/s2s/attachments/missing");
            Assert.False(r.IsSuccess);
            Assert.Equal(404, r.StatusCode);
            Assert.Null(r.Body);
        }
        Assert.False(body404.WasRead);
        Assert.True(body404.IsDisposed);
        Assert.False(breaker404.IsOpen("peer.local"));

        var body500a = new TrackingStream(RandomNumberGenerator.GetBytes(8192));
        var body500b = new TrackingStream(RandomNumberGenerator.GetBytes(8192));
        var call = 0;
        var (client500, breaker500, signer500) = CreateHttpClient(_ =>
            new HttpResponseMessage(HttpStatusCode.InternalServerError)
            {
                Content = new TrackingHttpContent(Interlocked.Increment(ref call) == 1 ? body500a : body500b, declaredLength: 8192),
            });
        using var _c2 = client500;
        using var _s2 = signer500;

        await using var r1 = await client500.SendSignedStreamAsync("peer.local", HttpMethod.Get, "/v1/s2s/attachments/err");
        await using var r2 = await client500.SendSignedStreamAsync("peer.local", HttpMethod.Get, "/v1/s2s/attachments/err");
        Assert.Equal(500, r1.StatusCode);
        Assert.Equal(500, r2.StatusCode);
        Assert.False(body500a.WasRead);
        Assert.True(body500a.IsDisposed);
        Assert.False(body500b.WasRead);
        Assert.True(body500b.IsDisposed);
        Assert.True(breaker500.IsOpen("peer.local"));
    }

    [Fact]
    public async Task SendSignedStreamAsync_SsrfBlocked_Returns403WithoutTrippingCircuitBreaker()
    {
        var (client, breaker, signer) = CreateHttpClient(
            _ => new HttpResponseMessage(HttpStatusCode.OK),
            allowPrivate: false,
            baseUrl: "http://127.0.0.1:5999");
        using var _c = client;
        using var _s = signer;

        for (var i = 0; i < 4; i++)
        {
            await using var res = await client.SendSignedStreamAsync("peer.local", HttpMethod.Get, "/v1/s2s/attachments/ssrf");
            Assert.False(res.IsSuccess);
            Assert.Equal(403, res.StatusCode);
        }

        Assert.False(breaker.IsOpen("peer.local"));
    }

    [Fact]
    public async Task SendSignedStreamAsync_NonPositiveMaxBytes_FallsBackToOneGiB()
    {
        var payload = RandomNumberGenerator.GetBytes(2048);
        var tracking = new TrackingStream(payload);
        var (client, _, signer) = CreateHttpClient(_ =>
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new TrackingHttpContent(tracking, declaredLength: payload.Length),
            });
        using var _c = client;
        using var _s = signer;

        await using var res = await client.SendSignedStreamAsync("peer.local", HttpMethod.Get, "/v1/s2s/attachments/default", maxBytes: 0);
        Assert.True(res.IsSuccess);
        var bounded = Assert.IsType<BoundedReadStream>(res.Body);
        Assert.Equal(FederationOptions.DefaultMaxAttachmentProxyBytes, bounded.MaxBytes);
    }

    // -------------------------------------------------------------------------
    // 3. FederationProxyController.DownloadAttachmentAsync tests
    // -------------------------------------------------------------------------

    private sealed class CapturingStreamHttpClient : IFederationHttpClient
    {
        public long? LastMaxBytes { get; private set; }
        public Func<long, S2SStreamResult> StreamFactory { get; set; } =
            _ => S2SStreamResult.Failure(503, "unconfigured");

        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default) =>
            Task.FromResult(new S2SHttpResult(false, 503, string.Empty, "unused"));

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(new S2SBinaryResult(false, 503, Array.Empty<byte>(), ErrorMessage: "unused"));

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default)
        {
            LastMaxBytes = maxBytes;
            return Task.FromResult(StreamFactory(maxBytes));
        }
    }

    private sealed class TrackingHttpResponseFeature : IHttpResponseFeature
    {
        public int StatusCode { get; set; } = 200;
        public string? ReasonPhrase { get; set; }
        public IHeaderDictionary Headers { get; set; } = new HeaderDictionary();
        public Stream Body { get; set; } = new MemoryStream();
        public bool HasStarted { get; set; }
        public void OnStarting(Func<object, Task> callback, object state) { }
        public void OnCompleted(Func<object, Task> callback, object state) { }
    }

    private sealed class TrackingLifetimeFeature : IHttpRequestLifetimeFeature
    {
        public CancellationToken RequestAborted { get; set; } = CancellationToken.None;
        public bool AbortCalled { get; private set; }
        public void Abort() => AbortCalled = true;
    }

    private sealed class StartedOnWriteStream : Stream
    {
        private readonly MemoryStream _inner = new();
        private readonly TrackingHttpResponseFeature _responseFeature;

        public StartedOnWriteStream(TrackingHttpResponseFeature responseFeature) => _responseFeature = responseFeature;
        public byte[] WrittenBytes => _inner.ToArray();

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => _inner.Length;
        public override long Position { get => _inner.Position; set => throw new NotSupportedException(); }
        public override void Flush() => _inner.Flush();
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count)
        {
            _responseFeature.HasStarted = true;
            _inner.Write(buffer, offset, count);
        }
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            _responseFeature.HasStarted = true;
            return _inner.WriteAsync(buffer, cancellationToken);
        }
    }

    private static (FederationProxyController Controller, TrackingHttpResponseFeature RespFeature, TrackingLifetimeFeature Lifetime, StartedOnWriteStream OutStream)
        CreateProxyController(FederationOptions opts, IFederationHttpClient httpClient)
    {
        var dbOpts = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase("perf02_" + Guid.NewGuid().ToString("N"))
            .Options;
        var db = new AppDbContext(dbOpts);
        var monitor = new MutableOptionsMonitor<FederationOptions>(opts);
        var registry = new FederationPeerRegistry(monitor);
        var limiter = new FederationDevicePeerRateLimiter(monitor);

        var controller = new FederationProxyController(
            db,
            monitor,
            registry,
            httpClient,
            limiter,
            NullLogger<FederationProxyController>.Instance);

        var respFeature = new TrackingHttpResponseFeature();
        var lifetime = new TrackingLifetimeFeature();
        var outStream = new StartedOnWriteStream(respFeature);
        respFeature.Body = outStream;

        var features = new FeatureCollection();
        features.Set<IHttpRequestFeature>(new HttpRequestFeature());
        features.Set<IHttpResponseFeature>(respFeature);
        features.Set<IHttpResponseBodyFeature>(new StreamResponseBodyFeature(outStream));
        features.Set<IHttpRequestLifetimeFeature>(lifetime);

        var httpContext = new DefaultHttpContext(features);
        httpContext.User = new ClaimsPrincipal(new ClaimsIdentity(new[]
        {
            new Claim(ClaimTypes.NameIdentifier, Guid.NewGuid().ToString()),
            new Claim("device_id", Guid.NewGuid().ToString()),
        }, "Test"));
        httpContext.Request.Headers[FederationAttachmentToken.HeaderName] = "valid-cap-token";

        controller.ControllerContext = new ControllerContext { HttpContext = httpContext };
        return (controller, respFeature, lifetime, outStream);
    }

    [Fact]
    public async Task ProxyController_StreamsBodyForwardsContentLengthHeadersDisposesResultAndWiresMaxAttachmentProxyBytes()
    {
        var payload = RandomNumberGenerator.GetBytes(900);
        var tracking = new TrackingStream(payload, chunkSize: 300);
        var stub = new CapturingStreamHttpClient
        {
            StreamFactory = max => S2SStreamResult.Success(
                200,
                new BoundedReadStream(tracking, max),
                contentLength: payload.LongLength,
                contentType: "application/octet-stream",
                headers: new Dictionary<string, string> { ["X-Gdot-Chunk-Count"] = "2" }),
        };

        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "home.local",
            MaxAttachmentProxyBytes = 1024,
        };
        var (controller, _, _, outStream) = CreateProxyController(opts, stub);

        var result = await controller.DownloadAttachmentAsync("peer.local", Guid.NewGuid(), ct: CancellationToken.None);

        Assert.IsType<EmptyResult>(result);
        Assert.Equal(1024L, stub.LastMaxBytes);
        Assert.Equal(200, controller.Response.StatusCode);
        Assert.Equal(payload.LongLength, controller.Response.ContentLength);
        Assert.Equal("application/octet-stream", controller.Response.ContentType);
        Assert.Equal("2", controller.Response.Headers["X-Gdot-Chunk-Count"].ToString());
        Assert.Equal(payload, outStream.WrittenBytes);
        Assert.True(tracking.IsDisposed);
    }

    [Fact]
    public async Task ProxyController_NonPositiveMaxAttachmentProxyBytes_FallsBackToOneGiB()
    {
        var tracking = new TrackingStream(new byte[] { 1, 2, 3, 4 });
        var stub = new CapturingStreamHttpClient
        {
            StreamFactory = max => S2SStreamResult.Success(200, new BoundedReadStream(tracking, max), 4, "application/octet-stream"),
        };

        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "home.local",
            MaxAttachmentProxyBytes = -10,
        };
        var (controller, _, _, _) = CreateProxyController(opts, stub);

        await controller.DownloadAttachmentAsync("peer.local", Guid.NewGuid(), ct: CancellationToken.None);

        Assert.Equal(FederationOptions.DefaultMaxAttachmentProxyBytes, stub.LastMaxBytes);
        Assert.True(tracking.IsDisposed);
    }

    [Fact]
    public async Task ProxyController_MidStreamOverflowAfterHeadersStarted_AbortsConnectionCleanly()
    {
        // Cap = 1024; upstream yields 4096 in 512-byte chunks.
        // Chunks 1 & 2 (1024 bytes) write to Response.Body -> Response.HasStarted becomes true.
        // Chunk 3 triggers S2SPayloadTooLargeException -> controller must call HttpContext.Abort() cleanly.
        var payload = RandomNumberGenerator.GetBytes(4096);
        var tracking = new TrackingStream(payload, chunkSize: 512);
        var stub = new CapturingStreamHttpClient
        {
            StreamFactory = max => S2SStreamResult.Success(
                200,
                new BoundedReadStream(tracking, max),
                contentLength: null,
                contentType: "application/octet-stream"),
        };

        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "home.local",
            MaxAttachmentProxyBytes = 1024,
        };
        var (controller, respFeature, lifetime, _) = CreateProxyController(opts, stub);

        var result = await controller.DownloadAttachmentAsync("peer.local", Guid.NewGuid(), ct: CancellationToken.None);

        Assert.IsType<EmptyResult>(result);
        Assert.True(respFeature.HasStarted);
        Assert.True(lifetime.AbortCalled);
        Assert.True(tracking.IsDisposed);
    }

    [Fact]
    public async Task ProxyController_OverflowBeforeHeadersStarted_Returns413Json()
    {
        // Cap = 512; upstream yields 1024 in one chunk -> first ReadAsync throws before any WriteAsync.
        var payload = RandomNumberGenerator.GetBytes(1024);
        var tracking = new TrackingStream(payload, chunkSize: 1024);
        var stub = new CapturingStreamHttpClient
        {
            StreamFactory = max => S2SStreamResult.Success(
                200,
                new BoundedReadStream(tracking, max),
                contentLength: null,
                contentType: "application/octet-stream"),
        };

        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "home.local",
            MaxAttachmentProxyBytes = 512,
        };
        var (controller, respFeature, lifetime, _) = CreateProxyController(opts, stub);

        var result = await controller.DownloadAttachmentAsync("peer.local", Guid.NewGuid(), ct: CancellationToken.None);

        var obj = Assert.IsType<ObjectResult>(result);
        Assert.Equal(StatusCodes.Status413PayloadTooLarge, obj.StatusCode);
        Assert.False(respFeature.HasStarted);
        Assert.False(lifetime.AbortCalled);
        Assert.True(tracking.IsDisposed);
    }
}
