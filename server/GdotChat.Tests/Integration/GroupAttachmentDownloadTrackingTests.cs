using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Application.Interfaces;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Anonymous attachment chunk download integration tests: multi-recipient / multi-device access,
/// TTL expiry purge, and per-token / per-IP / global 429 rate limits.
/// </summary>
[Collection("Integration")]
public sealed class GroupAttachmentDownloadTrackingTests
{
    private const int PlainSize = 128;
    private readonly GdotChatWebApplicationFactory _factory;

    public GroupAttachmentDownloadTrackingTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static (string Token, string Hash) NewTokenPair()
    {
        var raw = RandomNumberGenerator.GetBytes(32);
        return (Convert.ToBase64String(raw), Convert.ToBase64String(SHA256.HashData(raw)));
    }

    private static async Task<(Guid Id, byte[] Chunk, string Token)> UploadReadyAsync(
        HttpClient senderClient,
        CreateAttachmentRequest req)
    {
        var (token, hash) = NewTokenPair();
        using var createReq = new HttpRequestMessage(HttpMethod.Post, "/v1/attachments")
        {
            Content = JsonContent.Create(req),
        };
        createReq.Headers.Add(AttachmentsController.DownloadTokenHashHeader, hash);
        var createRes = await senderClient.SendAsync(createReq);
        createRes.EnsureSuccessStatusCode();
        var created = (await createRes.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        var chunk = RandomNumberGenerator.GetBytes((int)req.SizeBytes + 16);
        using (var c = new ByteArrayContent(chunk))
        {
            c.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            (await senderClient.PutAsync($"/v1/attachments/{created.AttachmentId}/chunks/0", c)).EnsureSuccessStatusCode();
        }
        (await senderClient.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null)).EnsureSuccessStatusCode();
        return (created.AttachmentId, chunk, token);
    }

    private static Task<HttpResponseMessage> GetAnonChunkAsync(HttpClient anon, Guid id, int idx, string? token)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{id}/chunks/{idx}/anonymous");
        if (token is not null)
            req.Headers.Add(AttachmentsController.DownloadTokenHeader, token);
        return anon.SendAsync(req);
    }

    [Fact]
    public async Task OneToOne_RequiresAnotherUserWithADevice()
    {
        var setup = _factory.CreateClient();
        var sender = await setup.RegisterAsync();
        using var senderClient = TestFlows.ClientFor(_factory, sender);
        var (_, hash) = NewTokenPair();
        senderClient.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, hash);

        var self = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(sender.UserId, PlainSize, null));
        Assert.Equal(HttpStatusCode.BadRequest, self.StatusCode);
        var none = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(null, PlainSize, null));
        Assert.Equal(HttpStatusCode.BadRequest, none.StatusCode);
        var ghost = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(Guid.NewGuid(), PlainSize, null));
        Assert.Equal(HttpStatusCode.NotFound, ghost.StatusCode);
    }

    [Fact]
    public async Task GroupAttachment_MultipleRecipientsDownloadAnonymously_AndTtlPurgeRemovesBlob()
    {
        var setup = _factory.CreateClient();
        var alice = await setup.RegisterAsync();
        var bob = await setup.RegisterAsync();
        var carol = await setup.RegisterAsync();

        using var aliceClient = TestFlows.ClientFor(_factory, alice);
        using var anon = _factory.CreateClient();

        var group = await SignedGroup.CreateAsync(aliceClient, alice, [bob, carol]);

        var (id, chunk, token) = await UploadReadyAsync(aliceClient, new CreateAttachmentRequest(null, PlainSize, group.Id));

        // Multiple anonymous downloads (simulating bob, carol, and additional devices) all succeed without deleting early.
        for (var i = 0; i < 4; i++)
        {
            using var res = await GetAnonChunkAsync(anon, id, 0, token);
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            Assert.Equal(chunk, await res.Content.ReadAsByteArrayAsync());
        }

        // Expire and purge -> row & blob deleted, token now returns 404.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.Attachments.FirstAsync(a => a.Id == id);
            row.ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-1);
            await db.SaveChangesAsync();

            var purger = scope.ServiceProvider.GetRequiredService<IAttachmentService>();
            await purger.PurgeExpiredAsync(CancellationToken.None);
            Assert.False(await db.Attachments.AnyAsync(a => a.Id == id));
        }

        using var afterPurge = await GetAnonChunkAsync(anon, id, 0, token);
        Assert.Equal(HttpStatusCode.NotFound, afterPurge.StatusCode);
    }

    [Fact]
    public async Task AnonymousAttachmentChunk_PerTokenAndPerIpAndGlobalRateLimits_Return429()
    {
        // Per-token limit (2/min)
        using (var tokenFactory = _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Attachments:ChunkPermitLimit", "2");
            b.UseSetting("Attachments:AnonymousChunkDownloadIpPermitLimit", "50");
            b.UseSetting("Attachments:AnonymousChunkDownloadGlobalPermitLimit", "50");
        }))
        {
            var a = await tokenFactory.CreateClient().RegisterAsync();
            var b = await tokenFactory.CreateClient().RegisterAsync();
            using var cA = TestFlows.ClientFor(tokenFactory, a);
            using var anon = tokenFactory.CreateClient();

            var (id1, _, t1) = await UploadReadyAsync(cA, new CreateAttachmentRequest(b.UserId, PlainSize));
            var (id2, _, t2) = await UploadReadyAsync(cA, new CreateAttachmentRequest(b.UserId, PlainSize));

            Assert.Equal(HttpStatusCode.OK, (await GetAnonChunkAsync(anon, id1, 0, t1)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await GetAnonChunkAsync(anon, id1, 0, t1)).StatusCode);
            using var lim = await GetAnonChunkAsync(anon, id1, 0, t1);
            Assert.Equal(HttpStatusCode.TooManyRequests, lim.StatusCode);
            Assert.True(lim.Headers.Contains("Retry-After"));
            // Separate token still succeeds.
            Assert.Equal(HttpStatusCode.OK, (await GetAnonChunkAsync(anon, id2, 0, t2)).StatusCode);
        }

        // Global limit (2/min)
        using (var globalFactory = _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Attachments:ChunkPermitLimit", "50");
            b.UseSetting("Attachments:AnonymousChunkDownloadIpPermitLimit", "50");
            b.UseSetting("Attachments:AnonymousChunkDownloadGlobalPermitLimit", "2");
        }))
        {
            var a = await globalFactory.CreateClient().RegisterAsync();
            var b = await globalFactory.CreateClient().RegisterAsync();
            using var cA = TestFlows.ClientFor(globalFactory, a);
            using var anon = globalFactory.CreateClient();

            var (id1, _, t1) = await UploadReadyAsync(cA, new CreateAttachmentRequest(b.UserId, PlainSize));
            var (id2, _, t2) = await UploadReadyAsync(cA, new CreateAttachmentRequest(b.UserId, PlainSize));
            var (id3, _, t3) = await UploadReadyAsync(cA, new CreateAttachmentRequest(b.UserId, PlainSize));

            Assert.Equal(HttpStatusCode.OK, (await GetAnonChunkAsync(anon, id1, 0, t1)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await GetAnonChunkAsync(anon, id2, 0, t2)).StatusCode);
            Assert.Equal(HttpStatusCode.TooManyRequests, (await GetAnonChunkAsync(anon, id3, 0, t3)).StatusCode);
        }

        // Per-IP limit (2/min)
        using (var ipFactory = _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Attachments:ChunkPermitLimit", "50");
            b.UseSetting("Attachments:AnonymousChunkDownloadIpPermitLimit", "2");
            b.UseSetting("Attachments:AnonymousChunkDownloadGlobalPermitLimit", "50");
        }))
        {
            var a = await ipFactory.CreateClient().RegisterAsync();
            var b = await ipFactory.CreateClient().RegisterAsync();
            using var cA = TestFlows.ClientFor(ipFactory, a);
            using var anon = ipFactory.CreateClient();

            var (id1, _, t1) = await UploadReadyAsync(cA, new CreateAttachmentRequest(b.UserId, PlainSize));
            Assert.Equal(HttpStatusCode.OK, (await GetAnonChunkAsync(anon, id1, 0, t1)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await GetAnonChunkAsync(anon, id1, 0, t1)).StatusCode);
            Assert.Equal(HttpStatusCode.TooManyRequests, (await GetAnonChunkAsync(anon, id1, 0, t1)).StatusCode);
        }
    }
}
