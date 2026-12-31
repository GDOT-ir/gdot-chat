using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class GroupAttachmentTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public GroupAttachmentTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task GroupAttachment_NonMemberCannotCreate_ValidTokenDownloadsAnonymously_WrongToken404()
    {
        var setup = _factory.CreateClient();
        var alice = await setup.RegisterAsync();
        var bob = await setup.RegisterAsync();
        var carol = await setup.RegisterAsync();

        using var aliceClient = TestFlows.ClientFor(_factory, alice);
        using var carolClient = TestFlows.ClientFor(_factory, carol);
        using var anonClient = _factory.CreateClient();

        var group = await SignedGroup.CreateAsync(aliceClient, alice, [bob]);

        var tokenRaw = RandomNumberGenerator.GetBytes(32);
        var token = Convert.ToBase64String(tokenRaw);
        var tokenHash = Convert.ToBase64String(SHA256.HashData(tokenRaw));
        aliceClient.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, tokenHash);
        carolClient.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, tokenHash);

        // Non-member Carol cannot create a group attachment (403).
        var carolCreate = await carolClient.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(null, 64, group.Id));
        Assert.Equal(HttpStatusCode.Forbidden, carolCreate.StatusCode);

        // Member Alice creates, uploads, and completes a group attachment.
        var create = await aliceClient.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(null, 64, group.Id));
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var att = (await create.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        var chunk = RandomNumberGenerator.GetBytes(64 + 16);
        using (var c = new ByteArrayContent(chunk))
        {
            c.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            Assert.Equal(HttpStatusCode.NoContent, (await aliceClient.PutAsync($"/v1/attachments/{att.AttachmentId}/chunks/0", c)).StatusCode);
        }
        Assert.Equal(HttpStatusCode.NoContent, (await aliceClient.PostAsync($"/v1/attachments/{att.AttachmentId}/complete", null)).StatusCode);

        // Valid capability token downloads anonymously with no Authorization header.
        using (var req = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{att.AttachmentId}/chunks/0/anonymous"))
        {
            req.Headers.Add(AttachmentsController.DownloadTokenHeader, token);
            using var res = await anonClient.SendAsync(req);
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            Assert.Equal(chunk, await res.Content.ReadAsByteArrayAsync());
        }

        // Missing or wrong token returns 404.
        Assert.Equal(HttpStatusCode.NotFound, (await anonClient.GetAsync($"/v1/attachments/{att.AttachmentId}/chunks/0/anonymous")).StatusCode);
        using (var badReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{att.AttachmentId}/chunks/0/anonymous"))
        {
            badReq.Headers.Add(AttachmentsController.DownloadTokenHeader, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
            using var badRes = await anonClient.SendAsync(badReq);
            Assert.Equal(HttpStatusCode.NotFound, badRes.StatusCode);
        }
    }
}
