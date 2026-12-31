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

[Collection("Integration")]
public sealed class AttachmentRelayE2ETests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public AttachmentRelayE2ETests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task FullUploadAnonymousDownloadAndTtlPurge_Flow_WithFreshUsers()
    {
        var setup = _factory.CreateClient();
        var alice = await setup.RegisterAsync();
        var bob = await setup.RegisterAsync();

        using var aliceClient = TestFlows.ClientFor(_factory, alice);
        using var anonClient = _factory.CreateClient();

        var plaintext = RandomNumberGenerator.GetBytes(2048);
        var key = RandomNumberGenerator.GetBytes(32);
        var noncePrefix = RandomNumberGenerator.GetBytes(8);
        var ciphertext = EncryptChunk(plaintext, key, noncePrefix);

        var tokenRaw = RandomNumberGenerator.GetBytes(32);
        var token = Convert.ToBase64String(tokenRaw);
        var tokenHash = Convert.ToBase64String(SHA256.HashData(tokenRaw));
        aliceClient.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, tokenHash);

        var createRes = await aliceClient.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(bob.UserId, plaintext.Length));
        Assert.Equal(HttpStatusCode.Created, createRes.StatusCode);
        var created = (await createRes.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        using (var c = new ByteArrayContent(ciphertext))
        {
            c.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            Assert.Equal(HttpStatusCode.NoContent, (await aliceClient.PutAsync($"/v1/attachments/{created.AttachmentId}/chunks/0", c)).StatusCode);
        }
        Assert.Equal(HttpStatusCode.NoContent, (await aliceClient.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null)).StatusCode);

        // Anonymous download with valid capability token succeeds and sets Cache-Control: private, no-store.
        using (var req = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{created.AttachmentId}/chunks/0/anonymous"))
        {
            req.Headers.Add(AttachmentsController.DownloadTokenHeader, token);
            using var res = await anonClient.SendAsync(req);
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            Assert.Equal(ciphertext, await res.Content.ReadAsByteArrayAsync());
            Assert.NotNull(res.Headers.CacheControl);
            Assert.True(res.Headers.CacheControl!.Private);
            Assert.True(res.Headers.CacheControl.NoStore);
        }

        // Expire attachment and run purge -> row & blob removed, old token returns 404.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.Attachments.FirstAsync(a => a.Id == created.AttachmentId);
            row.ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-5);
            await db.SaveChangesAsync();

            var purger = scope.ServiceProvider.GetRequiredService<IAttachmentService>();
            await purger.PurgeExpiredAsync(CancellationToken.None);
        }

        using (var afterPurgeReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{created.AttachmentId}/chunks/0/anonymous"))
        {
            afterPurgeReq.Headers.Add(AttachmentsController.DownloadTokenHeader, token);
            using var afterPurgeRes = await anonClient.SendAsync(afterPurgeReq);
            Assert.Equal(HttpStatusCode.NotFound, afterPurgeRes.StatusCode);
        }
    }

    private static byte[] EncryptChunk(byte[] plaintext, byte[] key, byte[] noncePrefix)
    {
        var nonce = new byte[12];
        Buffer.BlockCopy(noncePrefix, 0, nonce, 0, 8);
        var ciphertext = new byte[plaintext.Length];
        var tag = new byte[16];
        using var gcm = new AesGcm(key, 16);
        gcm.Encrypt(nonce, plaintext, ciphertext, tag, "aad"u8.ToArray());
        var combined = new byte[ciphertext.Length + tag.Length];
        Buffer.BlockCopy(ciphertext, 0, combined, 0, ciphertext.Length);
        Buffer.BlockCopy(tag, 0, combined, ciphertext.Length, tag.Length);
        return combined;
    }
}
