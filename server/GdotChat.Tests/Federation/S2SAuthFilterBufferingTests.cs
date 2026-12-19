using System.Security.Cryptography;
using System.Text;
using GdotChat.Api.Security;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Federation;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

/// <summary>
/// SEC-03: S2SAuthFilter must pre-validate headers before touching the body, enforce a strict body cap
/// (Content-Length and chunked), stream-hash the body, and leave it rewound for model binding.
/// Every test builds its own peer keys, options, verifier and request (no shared state).
/// </summary>
public sealed class S2SAuthFilterBufferingTests
{
    private const string Origin = "peer-a.test";
    private const string Local = "local-b.test";
    private const string Path = "/v1/s2s/messages";

    private sealed class StaticOptionsMonitor<T>(T value) : IOptionsMonitor<T>
    {
        public T CurrentValue => value;
        public T Get(string? name) => value;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    /// <summary>Non-seekable stream that counts bytes handed out; optionally throws on any read.</summary>
    private sealed class CountingStream(byte[] data, bool throwOnRead = false, long? virtualLength = null) : Stream
    {
        private long _pos;
        private readonly long _length = virtualLength ?? data.Length;
        public long BytesRead { get; private set; }
        public int ReadCalls { get; private set; }
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));

        public override int Read(Span<byte> buffer)
        {
            ReadCalls++;
            if (throwOnRead) throw new InvalidOperationException("Body must not be read.");
            var n = (int)Math.Min(buffer.Length, _length - _pos);
            if (n <= 0) return 0;
            for (var i = 0; i < n; i++)
                buffer[i] = _pos + i < data.Length ? data[_pos + i] : (byte)'x';
            _pos += n;
            BytesRead += n;
            return n;
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            ValueTask.FromResult(Read(buffer.Span));

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            Task.FromResult(Read(buffer.AsSpan(offset, count)));
    }

    private sealed class Fixture : IDisposable
    {
        public required Ed25519FederationSigner Signer { get; init; }
        public required FederationOptions Options { get; init; }
        public required S2SRequestVerifier Verifier { get; init; }
        public required BoundedS2SNonceCache NonceCache { get; init; }
        public required S2SAuthFilter Filter { get; init; }
        public required DateTimeOffset Now { get; init; }
        public void Dispose() => Signer.Dispose();
    }

    private static Fixture CreateFixture(bool enabled = true, int maxBody = 4096, bool peerEnabled = true)
    {
        var signer = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var opts = new FederationOptions
        {
            Enabled = enabled,
            ServerDomain = Local,
            ClockSkewSeconds = 60,
            DefaultPeerRateLimitPerMinute = 10_000,
            MaxS2SRequestBodyBytes = maxBody,
            Peers =
            [
                new FederationPeerConfig
                {
                    Domain = Origin,
                    BaseUrl = "https://" + Origin,
                    PublicKeyBase64 = Convert.ToBase64String(signer.PublicKey),
                    Enabled = peerEnabled,
                },
            ],
        };
        var now = DateTimeOffset.UtcNow;
        var monitor = new StaticOptionsMonitor<FederationOptions>(opts);
        var nonceCache = new BoundedS2SNonceCache();
        var verifier = new S2SRequestVerifier(new FederationPeerRegistry(monitor), nonceCache, new PeerRateLimiter(), () => now);
        return new Fixture
        {
            Signer = signer, Options = opts, Verifier = verifier, NonceCache = nonceCache,
            Filter = new S2SAuthFilter(verifier, monitor), Now = now,
        };
    }

    private static Dictionary<string, string> SignedHeaders(Fixture f, byte[] body, string? nonce = null)
    {
        var s = S2SRequestSigner.Sign(f.Signer, "POST", Path, body, Origin, Local, f.Now, nonce);
        return new()
        {
            [S2SHeaders.Origin] = s.OriginDomain,
            [S2SHeaders.Destination] = s.DestinationDomain,
            [S2SHeaders.Timestamp] = s.TimestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture),
            [S2SHeaders.Nonce] = s.Nonce,
            [S2SHeaders.Signature] = s.SignatureBase64,
        };
    }

    private sealed record Outcome(ResourceExecutingContext Context, bool NextCalled, byte[]? DownstreamBody);

    private static async Task<Outcome> RunAsync(Fixture f, Stream body, IDictionary<string, string> headers, long? contentLength)
    {
        var http = new DefaultHttpContext();
        http.Request.Method = "POST";
        http.Request.Path = Path;
        http.Request.Body = body;
        http.Request.ContentLength = contentLength;
        http.Request.ContentType = "application/json";
        foreach (var kv in headers) http.Request.Headers[kv.Key] = kv.Value;

        var actx = new ActionContext(http, new RouteData(), new ActionDescriptor());
        var ctx = new ResourceExecutingContext(actx, new List<IFilterMetadata>(), new List<IValueProviderFactory>());
        var nextCalled = false;
        byte[]? downstream = null;
        await f.Filter.OnResourceExecutionAsync(ctx, async () =>
        {
            nextCalled = true;
            Assert.Equal(0, http.Request.Body.Position);
            using var ms = new MemoryStream();
            await http.Request.Body.CopyToAsync(ms);
            downstream = ms.ToArray();
            return new ResourceExecutedContext(actx, new List<IFilterMetadata>());
        });
        return new Outcome(ctx, nextCalled, downstream);
    }

    private static (int Status, string Error) ErrorOf(ResourceExecutingContext ctx)
    {
        var obj = Assert.IsType<ObjectResult>(ctx.Result);
        var err = obj.Value!.GetType().GetProperty("error")!.GetValue(obj.Value) as string;
        return (obj.StatusCode!.Value, err!);
    }

    public static IEnumerable<object[]> HeaderFailures()
    {
        // (name, enabled, peerEnabled, mutate, expectedStatus, expectedError)
        yield return ["disabled", false, true, "none", 404, "FEDERATION_DISABLED"];
        yield return ["missing-origin", true, true, "no-origin", 401, "INVALID_ORIGIN"];
        yield return ["invalid-origin", true, true, "bad-origin", 401, "INVALID_ORIGIN"];
        yield return ["dest-mismatch", true, true, "bad-dest", 403, "DESTINATION_MISMATCH"];
        yield return ["disallowed-peer", true, false, "none", 403, "PEER_NOT_ALLOWED"];
        yield return ["bad-timestamp", true, true, "bad-ts", 401, "INVALID_TIMESTAMP"];
        yield return ["skewed-timestamp", true, true, "skew-ts", 401, "TIMESTAMP_SKEW"];
        yield return ["bad-nonce", true, true, "bad-nonce", 401, "INVALID_NONCE"];
        yield return ["missing-signature", true, true, "no-sig", 401, "MISSING_SIGNATURE"];
        yield return ["invalid-base64-signature", true, true, "bad-sig", 401, "INVALID_SIGNATURE_FORMAT"];
        yield return ["short-signature", true, true, "short-sig", 401, "INVALID_SIGNATURE_LENGTH"];
    }

    [Theory]
    [MemberData(nameof(HeaderFailures))]
    public async Task HeaderFailures_RejectBeforeReadingASingleBodyByte(
        string name, bool enabled, bool peerEnabled, string mutate, int expectedStatus, string expectedError)
    {
        using var f = CreateFixture(enabled: enabled, peerEnabled: peerEnabled);
        var body = Encoding.UTF8.GetBytes("{\"case\":\"" + name + "\"}");
        var headers = SignedHeaders(f, body);
        switch (mutate)
        {
            case "no-origin": headers.Remove(S2SHeaders.Origin); break;
            case "bad-origin": headers[S2SHeaders.Origin] = "not a domain!!"; break;
            case "bad-dest": headers[S2SHeaders.Destination] = "someone-else.test"; break;
            case "bad-ts": headers[S2SHeaders.Timestamp] = "yesterday"; break;
            case "skew-ts": headers[S2SHeaders.Timestamp] = f.Now.AddHours(-1).ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture); break;
            case "bad-nonce": headers[S2SHeaders.Nonce] = "short"; break;
            case "no-sig": headers.Remove(S2SHeaders.Signature); break;
            case "bad-sig": headers[S2SHeaders.Signature] = "%%%not-base64%%%"; break;
            case "short-sig": headers[S2SHeaders.Signature] = Convert.ToBase64String(new byte[10]); break;
        }

        var stream = new CountingStream(body, throwOnRead: true);
        var outcome = await RunAsync(f, stream, headers, body.Length);

        Assert.False(outcome.NextCalled);
        var (status, error) = ErrorOf(outcome.Context);
        Assert.Equal(expectedStatus, status);
        Assert.Equal(expectedError, error);
        Assert.Equal(0, stream.BytesRead);
        Assert.Equal(0, stream.ReadCalls);
    }

    [Fact]
    public async Task ValidHeaders_ContentLengthOverCap_Returns413WithoutReadingBody()
    {
        using var f = CreateFixture(maxBody: 4096);
        var body = new byte[16];
        var headers = SignedHeaders(f, body);
        var stream = new CountingStream(body, throwOnRead: true, virtualLength: 10 * 1024 * 1024);

        var outcome = await RunAsync(f, stream, headers, 10L * 1024 * 1024);

        Assert.False(outcome.NextCalled);
        var obj = Assert.IsType<ObjectResult>(outcome.Context.Result);
        Assert.Equal(413, obj.StatusCode);
        Assert.Equal(S2SAuthFilter.BodyTooLargeErrorCode, obj.Value!.GetType().GetProperty("error")!.GetValue(obj.Value));
        Assert.Equal(4096, obj.Value!.GetType().GetProperty("maxBytes")!.GetValue(obj.Value));
        Assert.Equal(0, stream.BytesRead);
    }

    [Fact]
    public async Task ValidHeaders_ChunkedBodyOverCap_Returns413AndStopsRightPastCap()
    {
        const int max = 20 * 1024;
        using var f = CreateFixture(maxBody: max);
        var headers = SignedHeaders(f, new byte[1]);
        var stream = new CountingStream([], virtualLength: 8L * 1024 * 1024);

        var outcome = await RunAsync(f, stream, headers, contentLength: null);

        Assert.False(outcome.NextCalled);
        var (status, error) = ErrorOf(outcome.Context);
        Assert.Equal(413, status);
        Assert.Equal(S2SAuthFilter.BodyTooLargeErrorCode, error);
        // Must not drain the 8 MB stream: at most cap + one 16 KB chunk.
        Assert.True(stream.BytesRead <= max + S2SAuthFilter.ReadChunkBytes, $"read {stream.BytesRead} bytes");
        Assert.True(stream.BytesRead < 8L * 1024 * 1024);
    }

    [Fact]
    public async Task MisconfiguredCap_IsClampedTo1KB_NotDisabled()
    {
        using var f = CreateFixture(maxBody: 0);
        var small = Encoding.UTF8.GetBytes("{\"ok\":true}");
        var okOutcome = await RunAsync(f, new CountingStream(small), SignedHeaders(f, small), small.Length);
        Assert.True(okOutcome.NextCalled);

        var big = new byte[2048];
        var bigOutcome = await RunAsync(f, new CountingStream(big), SignedHeaders(f, big), contentLength: null);
        Assert.False(bigOutcome.NextCalled);
        Assert.Equal(413, ErrorOf(bigOutcome.Context).Status);
    }

    [Fact]
    public async Task ValidSignedMultiChunkBody_Succeeds_RewindsAndPreservesBytes()
    {
        using var f = CreateFixture(maxBody: 256 * 1024);
        var body = new byte[50 * 1024 + 123]; // spans 4 x 16 KB chunks
        RandomNumberGenerator.Fill(body);
        var headers = SignedHeaders(f, body);

        var outcome = await RunAsync(f, new CountingStream(body), headers, contentLength: null);

        Assert.True(outcome.NextCalled);
        Assert.Null(outcome.Context.Result);
        Assert.Equal(Origin, outcome.Context.HttpContext.Items[S2SAuthFilter.OriginDomainItemKey]);
        Assert.Equal(body, outcome.DownstreamBody);
    }

    [Fact]
    public async Task TamperedBody_FailsSignature_AndDoesNotRecordNonce()
    {
        using var f = CreateFixture(maxBody: 256 * 1024);
        var body = new byte[40 * 1024];
        RandomNumberGenerator.Fill(body);
        var nonce = S2SRequestSigner.GenerateNonce();
        var headers = SignedHeaders(f, body, nonce);
        var tampered = (byte[])body.Clone();
        tampered[^1] ^= 0xFF;

        var outcome = await RunAsync(f, new CountingStream(tampered), headers, tampered.Length);

        Assert.False(outcome.NextCalled);
        Assert.Equal((401, "INVALID_SIGNATURE"), ErrorOf(outcome.Context));
        // Nonce was not consumed: recording it now succeeds (it was not seen before).
        Assert.True(f.NonceCache.TryRecord(Origin, nonce, f.Now, TimeSpan.FromMinutes(5)));
    }

    [Fact]
    public async Task ReplayedNonce_IsRejectedAfterValidSignature()
    {
        using var f = CreateFixture();
        var body = Encoding.UTF8.GetBytes("{\"replay\":1}");
        var headers = SignedHeaders(f, body);
        Assert.True((await RunAsync(f, new CountingStream(body), headers, body.Length)).NextCalled);
        var second = await RunAsync(f, new CountingStream(body), headers, body.Length);
        Assert.False(second.NextCalled);
        Assert.Equal((401, "NONCE_REPLAY"), ErrorOf(second.Context));
    }

    [Fact]
    public void CanonicalBytesFromHash_MatchesRawBodyCanonicalBytes()
    {
        var body = RandomNumberGenerator.GetBytes(1000);
        var hex = Convert.ToHexString(SHA256.HashData(body)).ToLowerInvariant();
        var a = S2SRequestSigner.BuildCanonicalBytes("post", Path, body, Origin, Local, 123, "nonce-123456");
        var b = S2SRequestSigner.BuildCanonicalBytesFromBodyHash("post", Path, hex, Origin, Local, 123, "nonce-123456");
        Assert.Equal(a, b);
        Assert.StartsWith("gdot/s2s-req/v1\nPOST\n" + Path + "\n" + hex + "\n", Encoding.UTF8.GetString(b));
    }
}
