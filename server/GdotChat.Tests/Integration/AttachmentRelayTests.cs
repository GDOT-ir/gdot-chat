using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class AttachmentRelayTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public AttachmentRelayTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static (string Token, string Hash) NewTokenPair()
    {
        var raw = RandomNumberGenerator.GetBytes(32);
        return (Convert.ToBase64String(raw), Convert.ToBase64String(SHA256.HashData(raw)));
    }

    private static ByteArrayContent Bin(byte[] bytes)
    {
        var c = new ByteArrayContent(bytes);
        c.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        return c;
    }

    [Fact]
    public async Task UploadDownload_RequiresTokenHashOnCreate_ValidatesTokenAnonymously_AndOldRoutesRemoved()
    {
        var setup = _factory.CreateClient();
        var sender = await setup.RegisterAsync();
        var recipient = await setup.RegisterAsync();
        var stranger = await setup.RegisterAsync();

        using var senderClient = TestFlows.ClientFor(_factory, sender);
        using var recipientClient = TestFlows.ClientFor(_factory, recipient);
        using var strangerClient = TestFlows.ClientFor(_factory, stranger);
        using var anonClient = _factory.CreateClient();

        // Missing or bad X-Gdot-Download-Token-Hash is rejected with 400.
        Assert.Equal(HttpStatusCode.BadRequest, (await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(recipient.UserId, 128))).StatusCode);

        var (token, hash) = NewTokenPair();
        senderClient.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, hash);

        var create = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(recipient.UserId, 128));
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var created = (await create.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        var chunk = RandomNumberGenerator.GetBytes(128 + 16);
        // Stranger cannot upload chunks.
        Assert.Equal(HttpStatusCode.Forbidden, (await strangerClient.PutAsync($"/v1/attachments/{created.AttachmentId}/chunks/0", Bin(chunk))).StatusCode);
        // Sender uploads & completes.
        Assert.Equal(HttpStatusCode.NoContent, (await senderClient.PutAsync($"/v1/attachments/{created.AttachmentId}/chunks/0", Bin(chunk))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await senderClient.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null)).StatusCode);

        // Old signed-in chunk GET and download-complete are removed.
        var oldGet = await recipientClient.GetAsync($"/v1/attachments/{created.AttachmentId}/chunks/0");
        Assert.Contains(oldGet.StatusCode, new[] { HttpStatusCode.NotFound, HttpStatusCode.MethodNotAllowed, HttpStatusCode.Forbidden });
        var oldAck = await recipientClient.PostAsync($"/v1/attachments/{created.AttachmentId}/download-complete", null);
        Assert.Contains(oldAck.StatusCode, new[] { HttpStatusCode.NotFound, HttpStatusCode.MethodNotAllowed, HttpStatusCode.Forbidden });

        // Anonymous GET without token or wrong token -> 404.
        Assert.Equal(HttpStatusCode.NotFound, (await anonClient.GetAsync($"/v1/attachments/{created.AttachmentId}/chunks/0/anonymous")).StatusCode);
        var (wrongToken, _) = NewTokenPair();
        using (var badReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{created.AttachmentId}/chunks/0/anonymous"))
        {
            badReq.Headers.Add(AttachmentsController.DownloadTokenHeader, wrongToken);
            Assert.Equal(HttpStatusCode.NotFound, (await anonClient.SendAsync(badReq)).StatusCode);
        }

        // Anonymous GET with valid token -> 200 + exact ciphertext bytes.
        using (var okReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{created.AttachmentId}/chunks/0/anonymous"))
        {
            okReq.Headers.Add(AttachmentsController.DownloadTokenHeader, token);
            using var okRes = await anonClient.SendAsync(okReq);
            Assert.Equal(HttpStatusCode.OK, okRes.StatusCode);
            Assert.Equal(chunk, await okRes.Content.ReadAsByteArrayAsync());
        }
    }

    [Fact]
    public async Task Complete_FailsWhenChunkMissing_AndOversizeIsRejected()
    {
        var setup = _factory.CreateClient();
        var sender = await setup.RegisterAsync();
        var recipient = await setup.RegisterAsync();
        using var senderClient = TestFlows.ClientFor(_factory, sender);
        var (_, hash) = NewTokenPair();
        senderClient.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, hash);

        var oversize = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(recipient.UserId, 2L * 1024 * 1024 * 1024));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, oversize.StatusCode);

        var invalid = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(recipient.UserId, 0));
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);

        var create = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(recipient.UserId, 64));
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var created = (await create.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        // Complete without uploading chunk 0 -> 409 Conflict.
        Assert.Equal(HttpStatusCode.Conflict, (await senderClient.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null)).StatusCode);
    }

    [Fact]
    public async Task StatusAndDownload_EnforcePartyAndExpiry()
    {
        var setup = _factory.CreateClient();
        var sender = await setup.RegisterAsync();
        var recipient = await setup.RegisterAsync();
        var stranger = await setup.RegisterAsync();

        using var senderClient = TestFlows.ClientFor(_factory, sender);
        using var strangerClient = TestFlows.ClientFor(_factory, stranger);
        using var anonClient = _factory.CreateClient();

        var (token, hash) = NewTokenPair();
        senderClient.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, hash);

        var create = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(recipient.UserId, 64));
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var created = (await create.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        // Stranger cannot inspect status.
        Assert.Equal(HttpStatusCode.Forbidden, (await strangerClient.GetAsync($"/v1/attachments/{created.AttachmentId}")).StatusCode);

        var chunk = RandomNumberGenerator.GetBytes(64 + 16);
        Assert.Equal(HttpStatusCode.NoContent, (await senderClient.PutAsync($"/v1/attachments/{created.AttachmentId}/chunks/0", Bin(chunk))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await senderClient.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null)).StatusCode);

        // Out-of-range chunk returns 400.
        using (var oorReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{created.AttachmentId}/chunks/9/anonymous"))
        {
            oorReq.Headers.Add(AttachmentsController.DownloadTokenHeader, token);
            Assert.Equal(HttpStatusCode.BadRequest, (await anonClient.SendAsync(oorReq)).StatusCode);
        }

        // Expired attachment returns 404 even with valid token.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.Attachments.FirstAsync(a => a.Id == created.AttachmentId);
            row.ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-1);
            await db.SaveChangesAsync();
        }
        using (var expReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{created.AttachmentId}/chunks/0/anonymous"))
        {
            expReq.Headers.Add(AttachmentsController.DownloadTokenHeader, token);
            Assert.Equal(HttpStatusCode.NotFound, (await anonClient.SendAsync(expReq)).StatusCode);
        }
    }
}
