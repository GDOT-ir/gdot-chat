using System.Security.Cryptography;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Security;

public sealed class Sec70ChunkBodySizeGuardTests : IClassFixture<GdotChatWebApplicationFactory>
{
    private readonly GdotChatWebApplicationFactory _factory;

    public Sec70ChunkBodySizeGuardTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task RealCreatedUploads_AcceptValidMaxChunk_AndRejectOversizedWith413ChunkTooLarge()
    {
        using var anon = _factory.CreateClient();
        var alice = await anon.RegisterAsync();
        var bob = await anon.RegisterAsync();
        using var aliceClient = TestFlows.ClientFor(_factory, alice);
        aliceClient.DefaultRequestHeaders.Add(
            GdotChat.Api.Controllers.AttachmentsController.DownloadTokenHashHeader,
            Convert.ToBase64String(SHA256.HashData(RandomNumberGenerator.GetBytes(32))));

        var attOpts = _factory.Services.GetRequiredService<IOptions<AttachmentOptions>>().Value;
        var histOpts = _factory.Services.GetRequiredService<IOptions<HistoryBlobOptions>>().Value;

        // Real attachment upload: exact full chunk (ChunkSizeBytes + GcmTagBytes) succeeds.
        var createAtt = await aliceClient.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(bob.UserId, attOpts.ChunkSizeBytes));
        Assert.Equal(HttpStatusCode.Created, createAtt.StatusCode);
        var att = (await createAtt.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        var validAttChunk = new byte[attOpts.ChunkSizeBytes + AttachmentOptions.GcmTagBytes];
        using (var okRes = await aliceClient.PutAsync($"/v1/attachments/{att.AttachmentId}/chunks/0", new ByteArrayContent(validAttChunk)))
        {
            Assert.Equal(HttpStatusCode.NoContent, okRes.StatusCode);
        }

        // Real attachment upload: 1 byte over runtime bound -> 413 CHUNK_TOO_LARGE.
        var createAtt2 = await aliceClient.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(bob.UserId, attOpts.ChunkSizeBytes));
        createAtt2.EnsureSuccessStatusCode();
        var att2 = (await createAtt2.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;
        var tooBigAtt = new byte[attOpts.ChunkSizeBytes + AttachmentOptions.GcmTagBytes + 65_536 + 1];
        using (var badRes = await aliceClient.PutAsync($"/v1/attachments/{att2.AttachmentId}/chunks/0", new ByteArrayContent(tooBigAtt)))
        {
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, badRes.StatusCode);
            var body = await badRes.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(ChunkBodySizeGuard.ErrorCode, body.GetProperty("error").GetString());
        }

        // Real history-blob upload: 1 byte over runtime bound -> 413 CHUNK_TOO_LARGE.
        var aliceTablet = await TestFlows.LinkSecondDeviceAsync(_factory, alice);
        var createHist = await aliceClient.PostAsJsonAsync(
            "/v1/history-blobs",
            new CreateHistoryBlobRequest(aliceTablet.DeviceId, histOpts.ChunkSizeBytes));
        Assert.Equal(HttpStatusCode.Created, createHist.StatusCode);
        var hist = (await createHist.Content.ReadFromJsonAsync<CreateHistoryBlobResponse>())!;
        var tooBigHist = new byte[histOpts.ChunkSizeBytes + 65_536 + 1];
        using (var badHist = await aliceClient.PutAsync($"/v1/history-blobs/{hist.BlobId}/chunks/0", new ByteArrayContent(tooBigHist)))
        {
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, badHist.StatusCode);
            var body = await badHist.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(ChunkBodySizeGuard.ErrorCode, body.GetProperty("error").GetString());
        }
    }

    [Fact]
    public async Task KestrelHost_ChunkBodySizeGuard_EnforcesLimitBeforeHandlerAndOnStreamedRead()
    {
        const long maxBytes = 64 * 1024;
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseKestrel(k => k.Limits.MaxRequestBodySize = 16 * 1024);
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddControllers().AddApplicationPart(typeof(ProbeChunkController).Assembly);
        await using var app = builder.Build();
        app.MapControllers();
        await app.StartAsync();

        var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!;
        using var http = new HttpClient { BaseAddress = new Uri(addresses.Addresses.Single()) };

        // 1. Declared Content-Length over maxBytes -> immediate 413 CHUNK_TOO_LARGE.
        ProbeChunkController.BodyReadAttempted = false;
        using (var res = await http.PutAsync("/probe-chunk/declared", new ByteArrayContent(new byte[maxBytes + 1])))
        {
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, res.StatusCode);
            var json = await res.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(ChunkBodySizeGuard.ErrorCode, json.GetProperty("error").GetString());
            Assert.False(ProbeChunkController.BodyReadAttempted);
        }

        // 2. Chunked transfer (no Content-Length) over maxBytes -> bounded read throws 413 CHUNK_TOO_LARGE.
        using (var req = new HttpRequestMessage(HttpMethod.Put, "/probe-chunk/streamed"))
        {
            req.Headers.TransferEncodingChunked = true;
            req.Content = new PushStreamContent(maxBytes + 1024);
            using var res = await http.SendAsync(req);
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, res.StatusCode);
            var json = await res.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(ChunkBodySizeGuard.ErrorCode, json.GetProperty("error").GetString());
        }

        // 3. Exact maxBytes succeeds.
        using (var res = await http.PutAsync("/probe-chunk/streamed", new ByteArrayContent(new byte[maxBytes])))
        {
            Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        }
    }

    private sealed class PushStreamContent : HttpContent
    {
        private readonly long _totalBytes;
        public PushStreamContent(long totalBytes) => _totalBytes = totalBytes;

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            var buf = new byte[8192];
            long remaining = _totalBytes;
            while (remaining > 0)
            {
                var n = (int)Math.Min(buf.Length, remaining);
                await stream.WriteAsync(buf.AsMemory(0, n));
                remaining -= n;
            }
        }

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
    }
}

[ApiController]
[Route("probe-chunk")]
public sealed class ProbeChunkController : ControllerBase
{
    public static bool BodyReadAttempted;
    private const long MaxBytes = 64 * 1024;

    [HttpPut("declared")]
    [DisableRequestSizeLimit]
    public IActionResult Declared()
    {
        if (ChunkBodySizeGuard.ApplyAndCheck(this, MaxBytes) is { } rejected)
            return rejected;
        BodyReadAttempted = true;
        return NoContent();
    }

    [HttpPut("streamed")]
    [DisableRequestSizeLimit]
    public async Task<IActionResult> Streamed(CancellationToken ct)
    {
        if (ChunkBodySizeGuard.ApplyAndCheck(this, MaxBytes) is { } rejected)
            return rejected;
        try
        {
            await Request.Body.CopyToAsync(Stream.Null, ct);
            return NoContent();
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            return ChunkBodySizeGuard.ChunkTooLargeResult(this);
        }
    }
}
