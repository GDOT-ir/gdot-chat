using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// BUG-03 option B: a group attachment survives until every recipient device present
/// at send time has called download-complete (or TTL). 1:1 behaviour is unchanged.
/// Every test builds its own users/devices/groups.
/// </summary>
[Collection("Integration")]
public sealed class GroupAttachmentDownloadTrackingTests
{
    private const int PlainSize = 32;
    private readonly GdotChatWebApplicationFactory _factory;

    public GroupAttachmentDownloadTrackingTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private async Task<(AuthResultDto Auth, HttpClient Client)> NewUserAsync()
    {
        var auth = await _factory.CreateClient().RegisterAsync();
        var client = _factory.CreateClient();
        client.SetBearer(auth.AccessToken);
        return (auth, client);
    }

    private async Task<(AuthResultDto Auth, HttpClient Client)> LinkDeviceAsync(HttpClient existing)
    {
        var tokenResponse = await existing.PostAsync("/v1/devices/link-tokens", null);
        tokenResponse.EnsureSuccessStatusCode();
        var link = (await tokenResponse.Content.ReadFromJsonAsync<CreateDeviceLinkTokenResponse>())!;
        var (deviceReq, _) = TestData.CreateRegisterRequestWithKeys(oneTimePreKeyCount: 2);
        var redeem = await _factory.CreateClient().PostAsJsonAsync(
            "/v1/auth/device-link",
            new RedeemDeviceLinkRequest(link.Token, deviceReq.Device));
        redeem.EnsureSuccessStatusCode();
        var auth = (await redeem.Content.ReadFromJsonAsync<AuthResultDto>())!;
        var client = _factory.CreateClient();
        client.SetBearer(auth.AccessToken);
        return (auth, client);
    }

    private static async Task<GroupSummaryDto> CreateGroupAsync(HttpClient admin, params Guid[] members)
    {
        var res = await admin.PostAsJsonAsync("/v1/groups", new CreateGroupRequest(members, null));
        res.EnsureSuccessStatusCode();
        return (await res.Content.ReadFromJsonAsync<GroupSummaryDto>())!;
    }

    private static async Task<Guid> UploadGroupAttachmentAsync(HttpClient sender, AuthResultDto auth, Guid groupId)
    {
        var create = await sender.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(auth.UserId, auth.DeviceId, PlainSize, groupId));
        create.EnsureSuccessStatusCode();
        var created = (await create.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;
        var cipher = new byte[PlainSize + AttachmentOptions.GcmTagBytes];
        RandomNumberGenerator.Fill(cipher);
        Assert.Equal(HttpStatusCode.NoContent, (await sender.PutAsync(
            $"/v1/attachments/{created.AttachmentId}/chunks/0", new ByteArrayContent(cipher))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await sender.PostAsync(
            $"/v1/attachments/{created.AttachmentId}/complete", null)).StatusCode);
        return created.AttachmentId;
    }

    private static async Task DownloadAndCompleteAsync(HttpClient client, Guid attachmentId)
    {
        var dl = await client.GetAsync($"/v1/attachments/{attachmentId}/chunks/0");
        Assert.Equal(HttpStatusCode.OK, dl.StatusCode);
        var done = await client.PostAsync($"/v1/attachments/{attachmentId}/download-complete", null);
        Assert.Equal(HttpStatusCode.NoContent, done.StatusCode);
    }

    private async Task<bool> ExistsAsync(Guid attachmentId)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        return await db.Set<Attachment>().AnyAsync(a => a.Id == attachmentId);
    }

    private async Task<List<AttachmentDownload>> TrackedAsync(Guid attachmentId)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        return await db.Set<AttachmentDownload>().Where(d => d.AttachmentId == attachmentId).ToListAsync();
    }

    [Fact]
    public async Task FourMembers_FileStaysUntilLastRecipientDownloads()
    {
        var (admin, adminClient) = await NewUserAsync();
        var (bob, bobClient) = await NewUserAsync();
        var (carol, carolClient) = await NewUserAsync();
        var (dave, daveClient) = await NewUserAsync();
        var group = await CreateGroupAsync(adminClient, bob.UserId, carol.UserId, dave.UserId);

        var id = await UploadGroupAttachmentAsync(adminClient, admin, group.Id);
        var tracked = await TrackedAsync(id);
        Assert.Equal(
            new[] { bob.DeviceId, carol.DeviceId, dave.DeviceId }.OrderBy(x => x),
            tracked.Select(t => t.DeviceId).OrderBy(x => x));
        Assert.DoesNotContain(tracked, t => t.DeviceId == admin.DeviceId);

        await DownloadAndCompleteAsync(bobClient, id);
        Assert.True(await ExistsAsync(id));
        // Idempotent repeat from the same device doesn't count twice.
        Assert.Equal(HttpStatusCode.NoContent,
            (await bobClient.PostAsync($"/v1/attachments/{id}/download-complete", null)).StatusCode);
        Assert.True(await ExistsAsync(id));

        await DownloadAndCompleteAsync(carolClient, id);
        Assert.True(await ExistsAsync(id));
        // Dave can still fetch after two others completed (the BUG-03 regression).
        await DownloadAndCompleteAsync(daveClient, id);

        Assert.False(await ExistsAsync(id));
        Assert.Empty(await TrackedAsync(id));
        var storage = _factory.Services.GetRequiredService<IAttachmentStorage>();
        Assert.Empty(await storage.ListChunksAsync(id, 1));
        Assert.Equal(HttpStatusCode.NotFound,
            (await bobClient.GetAsync($"/v1/attachments/{id}/chunks/0")).StatusCode);
    }

    [Fact]
    public async Task MultiDeviceMember_AllDevicesIncludingSendersOtherDevice_MustComplete()
    {
        var (admin, adminClient) = await NewUserAsync();
        var (adminPhone, adminPhoneClient) = await LinkDeviceAsync(adminClient);
        var (bob, bobClient) = await NewUserAsync();
        var (bobTablet, bobTabletClient) = await LinkDeviceAsync(bobClient);
        var (carol, carolClient) = await NewUserAsync();
        var group = await CreateGroupAsync(adminClient, bob.UserId, carol.UserId);

        var id = await UploadGroupAttachmentAsync(adminClient, admin, group.Id);
        Assert.Equal(4, (await TrackedAsync(id)).Count); // adminPhone, bob×2, carol

        await DownloadAndCompleteAsync(bobClient, id);
        await DownloadAndCompleteAsync(carolClient, id);
        await DownloadAndCompleteAsync(adminPhoneClient, id);
        Assert.True(await ExistsAsync(id)); // bob's tablet still pending
        await DownloadAndCompleteAsync(bobTabletClient, id);
        Assert.False(await ExistsAsync(id));
        _ = adminPhone;
        _ = bobTablet;
    }

    [Fact]
    public async Task RemovedMember_DoesNotBlockDeletion_AndOutsiderCannotComplete()
    {
        var (admin, adminClient) = await NewUserAsync();
        var (bob, bobClient) = await NewUserAsync();
        var (carol, carolClient) = await NewUserAsync();
        var (outsider, outsiderClient) = await NewUserAsync();
        var group = await CreateGroupAsync(adminClient, bob.UserId, carol.UserId);
        var id = await UploadGroupAttachmentAsync(adminClient, admin, group.Id);

        Assert.Equal(HttpStatusCode.Forbidden,
            (await outsiderClient.PostAsync($"/v1/attachments/{id}/download-complete", null)).StatusCode);
        Assert.True(await ExistsAsync(id));

        (await adminClient.PostAsJsonAsync(
            $"/v1/groups/{group.Id}/members/remove",
            new RemoveGroupMemberRequest(carol.UserId))).EnsureSuccessStatusCode();
        Assert.Equal(HttpStatusCode.Forbidden,
            (await carolClient.PostAsync($"/v1/attachments/{id}/download-complete", null)).StatusCode);

        await DownloadAndCompleteAsync(bobClient, id);
        Assert.False(await ExistsAsync(id));
        _ = outsider;
    }

    [Fact]
    public async Task LateJoiner_CanDownload_ButDoesNotTriggerDeletion()
    {
        var (admin, adminClient) = await NewUserAsync();
        var (bob, bobClient) = await NewUserAsync();
        var (late, lateClient) = await NewUserAsync();
        var group = await CreateGroupAsync(adminClient, bob.UserId);
        var id = await UploadGroupAttachmentAsync(adminClient, admin, group.Id);

        (await adminClient.PostAsJsonAsync(
            $"/v1/groups/{group.Id}/members",
            new AddGroupMembersRequest([late.UserId]))).EnsureSuccessStatusCode();
        await DownloadAndCompleteAsync(lateClient, id);
        Assert.True(await ExistsAsync(id));

        await DownloadAndCompleteAsync(bobClient, id);
        Assert.False(await ExistsAsync(id));
    }

    [Fact]
    public async Task OneToOne_DeletedOnFirstDownloadComplete_Unchanged()
    {
        var (sender, senderClient) = await NewUserAsync();
        var (recipient, recipientClient) = await NewUserAsync();
        var create = await senderClient.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(recipient.UserId, recipient.DeviceId, PlainSize, null));
        create.EnsureSuccessStatusCode();
        var created = (await create.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;
        var cipher = new byte[PlainSize + AttachmentOptions.GcmTagBytes];
        RandomNumberGenerator.Fill(cipher);
        await senderClient.PutAsync($"/v1/attachments/{created.AttachmentId}/chunks/0", new ByteArrayContent(cipher));
        await senderClient.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null);

        Assert.Empty(await TrackedAsync(created.AttachmentId));
        await DownloadAndCompleteAsync(recipientClient, created.AttachmentId);
        Assert.False(await ExistsAsync(created.AttachmentId));
        _ = sender;
    }

    [Fact]
    public async Task TtlPurge_RemovesGroupAttachmentAndTrackingRows()
    {
        var (admin, adminClient) = await NewUserAsync();
        var (bob, _) = await NewUserAsync();
        var (carol, _) = await NewUserAsync();
        var group = await CreateGroupAsync(adminClient, bob.UserId, carol.UserId);
        var id = await UploadGroupAttachmentAsync(adminClient, admin, group.Id);
        Assert.Equal(2, (await TrackedAsync(id)).Count);

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            var a = await db.Set<Attachment>().FirstAsync(x => x.Id == id);
            a.ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-1);
            await db.SaveChangesAsync();
        }

        await using (var purgeScope = _factory.Services.CreateAsyncScope())
        {
            var svc = purgeScope.ServiceProvider.GetRequiredService<IAttachmentService>();
            Assert.True(await svc.PurgeExpiredAsync() >= 1);
        }
        Assert.False(await ExistsAsync(id));
        Assert.Empty(await TrackedAsync(id));
    }

    [Fact]
    public async Task ConcurrentLastCompletions_StillDelete()
    {
        var (admin, adminClient) = await NewUserAsync();
        var members = new List<(AuthResultDto Auth, HttpClient Client)>();
        for (var i = 0; i < 4; i++) members.Add(await NewUserAsync());
        var group = await CreateGroupAsync(adminClient, members.Select(m => m.Auth.UserId).ToArray());
        var id = await UploadGroupAttachmentAsync(adminClient, admin, group.Id);

        foreach (var m in members)
            Assert.Equal(HttpStatusCode.OK, (await m.Client.GetAsync($"/v1/attachments/{id}/chunks/0")).StatusCode);
        var results = await Task.WhenAll(members.Select(m =>
            m.Client.PostAsync($"/v1/attachments/{id}/download-complete", null)));
        Assert.All(results, r => Assert.Equal(HttpStatusCode.NoContent, r.StatusCode));
        Assert.False(await ExistsAsync(id));
    }
}
