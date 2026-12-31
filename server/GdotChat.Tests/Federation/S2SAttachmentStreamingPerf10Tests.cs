using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Api.Controllers;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Infrastructure.Storage;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Federation;

/// <summary>
/// PERF-10: GET /v1/s2s/attachments/{id} streams encrypted chunks straight to the response body
/// (no MemoryStream + ToArray double buffering), keeps the X-Gdot-* headers and Content-Length,
/// answers 404 ATTACHMENT_BLOB_NOT_FOUND when a blob is missing before the response starts, and
/// aborts the connection when a later chunk fails after the response has started.
/// </summary>
[Collection("Integration")]
public sealed class S2SAttachmentStreamingPerf10Tests
{
    private const int ChunkSize = 1024;
    private const string Origin = "perf10-a.test";
    private const string Peer = "perf10-b.test";

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public S2SAttachmentStreamingPerf10Tests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private WebApplicationFactory<Program> CreateFactory(Ed25519FederationSigner peerSigner, IAttachmentStorage? storageOverride = null)
    {
        var serverSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        var peerPub = Convert.ToBase64String(peerSigner.PublicKey);
        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", Origin);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            builder.UseSetting("Federation:Peers:0:Domain", Peer);
            builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5999");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", peerPub);
            builder.UseSetting("Federation:Peers:0:Enabled", "true");
            builder.UseSetting("Attachments:ChunkSizeBytes", ChunkSize.ToString());

            if (storageOverride is not null)
            {
                builder.ConfigureServices(services =>
                {
                    services.RemoveAll<IAttachmentStorage>();
                    services.AddSingleton(storageOverride);
                });
            }
        });
    }

    private static HttpRequestMessage BuildSignedS2SRequest(
        Ed25519FederationSigner peerSigner,
        string pathAndQuery,
        string downloadToken)
    {
        var signed = S2SRequestSigner.Sign(peerSigner, "GET", pathAndQuery, Array.Empty<byte>(), Peer, Origin);
        var req = new HttpRequestMessage(HttpMethod.Get, pathAndQuery);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture));
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        req.Headers.TryAddWithoutValidation(FederationAttachmentToken.HeaderName, downloadToken);
        return req;
    }

    private sealed record UploadedAttachment(Guid Id, string Token, List<byte[]> Chunks, long PlainSize)
    {
        public byte[] Concatenated => Chunks.SelectMany(c => c).ToArray();
    }

    /// <summary>Creates its own isolated federated attachment with <paramref name="chunkCount"/> chunks.</summary>
    private static async Task<UploadedAttachment> UploadAsync(HttpClient client, int chunkCount)
    {
        var reg = await client.RegisterAsync(TestData.CreateRegisterRequest($"p10_{Guid.NewGuid():N}"[..16]));
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", reg.AccessToken);

        var plainSize = (long)ChunkSize * (chunkCount - 1) + ChunkSize / 2;
        client.DefaultRequestHeaders.TryAddWithoutValidation("X-Gdot-Download-Token-Hash", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        var createResp = await client.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(
            RecipientUserId: Guid.NewGuid(),
            SizeBytes: plainSize,
            GroupId: null,
            Federated: true));
        Assert.Equal(HttpStatusCode.Created, createResp.StatusCode);
        var created = await createResp.Content.ReadFromJsonAsync<CreateAttachmentResponse>(JsonOpts);
        Assert.NotNull(created);
        Assert.Equal(chunkCount, created!.ChunkCount);
        Assert.False(string.IsNullOrWhiteSpace(created.FederationDownloadToken));

        var chunks = new List<byte[]>();
        for (var i = 0; i < chunkCount; i++)
        {
            var plainLen = i < chunkCount - 1 ? ChunkSize : ChunkSize / 2;
            var cipher = RandomNumberGenerator.GetBytes(plainLen + 16);
            using var put = new HttpRequestMessage(HttpMethod.Put, $"/v1/attachments/{created.AttachmentId}/chunks/{i}")
            {
                Content = new ByteArrayContent(cipher),
            };
            put.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            var putResp = await client.SendAsync(put);
            Assert.Equal(HttpStatusCode.NoContent, putResp.StatusCode);
            chunks.Add(cipher);
        }

        var complete = await client.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null);
        Assert.Equal(HttpStatusCode.NoContent, complete.StatusCode);
        client.DefaultRequestHeaders.Authorization = null;

        return new UploadedAttachment(created.AttachmentId, created.FederationDownloadToken!, chunks, plainSize);
    }

    private static void AssertGdotHeaders(HttpResponseMessage resp, int chunkCount, long plainSize)
    {
        Assert.Equal(chunkCount.ToString(), resp.Headers.GetValues("X-Gdot-Chunk-Count").Single());
        Assert.Equal(ChunkSize.ToString(), resp.Headers.GetValues("X-Gdot-Chunk-Size").Single());
        Assert.Equal(plainSize.ToString(), resp.Headers.GetValues("X-Gdot-Plain-Size").Single());
        Assert.Equal("application/octet-stream", resp.Content.Headers.ContentType?.MediaType);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(1)]
    [InlineData(2)]
    public async Task SingleChunk_StreamsExactChunkBytes_WithGdotHeadersAndContentLength(int index)
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        await using var factory = CreateFactory(peerSigner);
        using var client = factory.CreateClient();
        var att = await UploadAsync(client, chunkCount: 3);

        using var req = BuildSignedS2SRequest(peerSigner, $"/v1/s2s/attachments/{att.Id}?chunk={index}", att.Token);
        var resp = await client.SendAsync(req);

        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        AssertGdotHeaders(resp, 3, att.PlainSize);
        var body = await resp.Content.ReadAsByteArrayAsync();
        Assert.Equal(att.Chunks[index], body);
        Assert.Equal(att.Chunks[index].LongLength, resp.Content.Headers.ContentLength);
    }

    [Fact]
    public async Task FullFile_WithoutChunkParam_StreamsConcatenatedChunksInOrder()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        await using var factory = CreateFactory(peerSigner);
        using var client = factory.CreateClient();
        var att = await UploadAsync(client, chunkCount: 4);

        using var req = BuildSignedS2SRequest(peerSigner, $"/v1/s2s/attachments/{att.Id}", att.Token);
        var resp = await client.SendAsync(req);

        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        AssertGdotHeaders(resp, 4, att.PlainSize);
        var body = await resp.Content.ReadAsByteArrayAsync();
        Assert.Equal(att.Concatenated, body);
        Assert.Equal(att.Concatenated.LongLength, resp.Content.Headers.ContentLength);
    }

    [Fact]
    public async Task SingleChunkAttachment_FullFileAndChunkZero_AreIdentical()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        await using var factory = CreateFactory(peerSigner);
        using var client = factory.CreateClient();
        var att = await UploadAsync(client, chunkCount: 1);

        using var full = BuildSignedS2SRequest(peerSigner, $"/v1/s2s/attachments/{att.Id}", att.Token);
        using var c0 = BuildSignedS2SRequest(peerSigner, $"/v1/s2s/attachments/{att.Id}?chunk=0", att.Token);
        var fullResp = await client.SendAsync(full);
        var c0Resp = await client.SendAsync(c0);

        Assert.Equal(HttpStatusCode.OK, fullResp.StatusCode);
        Assert.Equal(HttpStatusCode.OK, c0Resp.StatusCode);
        Assert.Equal(att.Chunks[0], await fullResp.Content.ReadAsByteArrayAsync());
        Assert.Equal(att.Chunks[0], await c0Resp.Content.ReadAsByteArrayAsync());
    }

    [Theory]
    [InlineData(null)]
    [InlineData(0)]
    public async Task MissingFirstOrSingleChunkBlob_Returns404BlobNotFound(int? chunk)
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        await using var factory = CreateFactory(peerSigner);
        using var client = factory.CreateClient();
        var att = await UploadAsync(client, chunkCount: 3);

        var storage = factory.Services.GetRequiredService<IAttachmentStorage>();
        await storage.DeleteAttachmentAsync(att.Id, 3);

        var path = chunk is int c ? $"/v1/s2s/attachments/{att.Id}?chunk={c}" : $"/v1/s2s/attachments/{att.Id}";
        using var req = BuildSignedS2SRequest(peerSigner, path, att.Token);
        var resp = await client.SendAsync(req);

        Assert.Equal(HttpStatusCode.NotFound, resp.StatusCode);
        Assert.Contains("ATTACHMENT_BLOB_NOT_FOUND", await resp.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task MissingLaterChunkBlob_FullFile_Returns404BeforeAnyByteIsSent()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        await using var factory = CreateFactory(peerSigner);
        using var client = factory.CreateClient();
        var att = await UploadAsync(client, chunkCount: 3);

        // Remove only chunk 2 by deleting everything and re-putting chunks 0 and 1.
        var storage = factory.Services.GetRequiredService<IAttachmentStorage>();
        await storage.DeleteAttachmentAsync(att.Id, 3);
        for (var i = 0; i < 2; i++)
            await storage.PutChunkAsync(att.Id, i, new MemoryStream(att.Chunks[i]), att.Chunks[i].Length);

        using var req = BuildSignedS2SRequest(peerSigner, $"/v1/s2s/attachments/{att.Id}", att.Token);
        var resp = await client.SendAsync(req);

        Assert.Equal(HttpStatusCode.NotFound, resp.StatusCode);
        Assert.Contains("ATTACHMENT_BLOB_NOT_FOUND", await resp.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task OutOfRangeChunk_StillReturns400()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        await using var factory = CreateFactory(peerSigner);
        using var client = factory.CreateClient();
        var att = await UploadAsync(client, chunkCount: 2);

        using var req = BuildSignedS2SRequest(peerSigner, $"/v1/s2s/attachments/{att.Id}?chunk=2", att.Token);
        var resp = await client.SendAsync(req);
        Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
    }

    // ---------------------------------------------------------------------------------------
    // Controller-level tests with a tracked HttpContext (lets us observe Response.HasStarted and
    // HttpContext.Abort(), which TestServer hides).
    // ---------------------------------------------------------------------------------------

    /// <summary>Storage whose GetChunkAsync fails for selected chunk indexes (stat still reports a size).</summary>
    private sealed class FailingGetStorage : IAttachmentStorage
    {
        private readonly InMemoryAttachmentStorage _inner = new();
        public HashSet<int> FailGetIndexes { get; } = new();
        public List<int> GetCalls { get; } = new();

        public Task PutChunkAsync(Guid a, int i, Stream s, long n, CancellationToken ct = default) => _inner.PutChunkAsync(a, i, s, n, ct);

        public Task GetChunkAsync(Guid a, int i, Stream destination, CancellationToken ct = default)
        {
            GetCalls.Add(i);
            if (FailGetIndexes.Contains(i))
                throw new FileNotFoundException("simulated blob loss between stat and read");
            return _inner.GetChunkAsync(a, i, destination, ct);
        }

        public Task<bool> ChunkExistsAsync(Guid a, int i, CancellationToken ct = default) => _inner.ChunkExistsAsync(a, i, ct);
        public Task<long?> GetChunkSizeAsync(Guid a, int i, CancellationToken ct = default) => _inner.GetChunkSizeAsync(a, i, ct);
        public Task<IReadOnlyList<StoredChunkInfo>> ListChunksAsync(Guid a, int n, CancellationToken ct = default) => _inner.ListChunksAsync(a, n, ct);
        public Task DeleteAttachmentAsync(Guid a, int n, CancellationToken ct = default) => _inner.DeleteAttachmentAsync(a, n, ct);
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
        public StartedOnWriteStream(TrackingHttpResponseFeature f) => _responseFeature = f;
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
            if (buffer.Length > 0) _responseFeature.HasStarted = true;
            return _inner.WriteAsync(buffer, cancellationToken);
        }
    }

    private sealed record Harness(
        S2SFederationController Controller,
        TrackingHttpResponseFeature Resp,
        TrackingLifetimeFeature Lifetime,
        StartedOnWriteStream Out,
        FailingGetStorage Storage,
        Ed25519FederationSigner Signer,
        AppDbContext Db);

    private static Harness CreateHarness()
    {
        var db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase("perf10_" + Guid.NewGuid().ToString("N"))
            .Options);
        var signer = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var storage = new FailingGetStorage();
        var federation = new StaticOptionsMonitor<FederationOptions>(new FederationOptions { Enabled = true, ServerDomain = Origin });

        var controller = new S2SFederationController(
            db,
            null!, null!, null!, null!, null!, null!, null!,
            federation,
            Options.Create(new RelayOptions()),
            Options.Create(new ServerInfoOptions()),
            Options.Create(new SealedSenderOptions()),
            Options.Create(new KtOptions()),
            signer,
            null!, null!,
            storage);

        var respFeature = new TrackingHttpResponseFeature();
        var lifetime = new TrackingLifetimeFeature();
        var outStream = new StartedOnWriteStream(respFeature);
        respFeature.Body = outStream;
        var features = new FeatureCollection();
        features.Set<IHttpRequestFeature>(new HttpRequestFeature());
        features.Set<IHttpResponseFeature>(respFeature);
        features.Set<IHttpResponseBodyFeature>(new StreamResponseBodyFeature(outStream));
        features.Set<IHttpRequestLifetimeFeature>(lifetime);
        var ctx = new DefaultHttpContext(features);
        controller.ControllerContext = new ControllerContext { HttpContext = ctx };
        return new Harness(controller, respFeature, lifetime, outStream, storage, signer, db);
    }

    private sealed class StaticOptionsMonitor<T> : IOptionsMonitor<T>
    {
        public StaticOptionsMonitor(T value) => CurrentValue = value;
        public T CurrentValue { get; }
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    private static async Task<(Guid Id, string Token, List<byte[]> Chunks)> SeedAsync(Harness h, int chunkCount)
    {
        var id = Guid.NewGuid();
        h.Db.Attachments.Add(new Attachment
        {
            Id = id,
            RecipientUserId = Guid.NewGuid(),
            PlainSizeBytes = ChunkSize * chunkCount,
            ChunkSizeBytes = ChunkSize,
            ChunkCount = chunkCount,
            Status = AttachmentStatus.Ready,
            CreatedAt = DateTimeOffset.UtcNow,
            ExpiresAt = DateTimeOffset.UtcNow.AddDays(1),
        });
        await h.Db.SaveChangesAsync();
        var chunks = new List<byte[]>();
        for (var i = 0; i < chunkCount; i++)
        {
            var c = RandomNumberGenerator.GetBytes(ChunkSize + 16);
            await h.Storage.PutChunkAsync(id, i, new MemoryStream(c), c.Length);
            chunks.Add(c);
        }
        var token = FederationAttachmentToken.Compute(h.Signer, id);
        h.Controller.HttpContext.Request.Headers[FederationAttachmentToken.HeaderName] = token;
        return (id, token, chunks);
    }

    [Fact]
    public async Task Controller_MultiChunk_WritesDirectlyToResponseBody_WithoutCopyingWholeFile()
    {
        var h = CreateHarness();
        var (id, _, chunks) = await SeedAsync(h, 3);

        var result = await h.Controller.GetAttachmentAsync(id, chunk: null, ct: CancellationToken.None);

        Assert.IsType<EmptyResult>(result);
        Assert.Equal(chunks.SelectMany(c => c).ToArray(), h.Out.WrittenBytes);
        Assert.Equal(chunks.Sum(c => (long)c.Length), h.Controller.Response.ContentLength);
        Assert.Equal("application/octet-stream", h.Controller.Response.ContentType);
        Assert.Equal(new[] { 0, 1, 2 }, h.Storage.GetCalls);
        Assert.False(h.Lifetime.AbortCalled);
    }

    [Fact]
    public async Task Controller_LaterChunkMissingAfterChunkZeroStreamed_AbortsInsteadOfTruncated200()
    {
        var h = CreateHarness();
        var (id, _, chunks) = await SeedAsync(h, 3);
        h.Storage.FailGetIndexes.Add(2); // vanishes between the stat pre-flight and the read

        var result = await h.Controller.GetAttachmentAsync(id, chunk: null, ct: CancellationToken.None);

        Assert.IsType<EmptyResult>(result);
        Assert.True(h.Resp.HasStarted);
        Assert.True(h.Lifetime.AbortCalled);
        // Only chunks 0 and 1 were written; the response was aborted rather than completed.
        Assert.Equal(chunks[0].Concat(chunks[1]).ToArray(), h.Out.WrittenBytes);
    }

    [Fact]
    public async Task Controller_FirstChunkMissingBeforeResponseStarts_Returns404Json()
    {
        var h = CreateHarness();
        var (id, _, _) = await SeedAsync(h, 3);
        h.Storage.FailGetIndexes.Add(0);

        var result = await h.Controller.GetAttachmentAsync(id, chunk: null, ct: CancellationToken.None);

        var obj = Assert.IsType<NotFoundObjectResult>(result);
        Assert.Contains("ATTACHMENT_BLOB_NOT_FOUND", JsonSerializer.Serialize(obj.Value));
        Assert.False(h.Resp.HasStarted);
        Assert.False(h.Lifetime.AbortCalled);
        Assert.Null(h.Controller.Response.ContentLength);
    }
}
