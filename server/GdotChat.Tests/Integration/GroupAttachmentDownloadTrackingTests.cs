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
/// at send time has called download-complete (or TTL). BUG-04: 1:1 media is tracked the same way
/// (every device of the contact and the sender's other devices).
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

    private async Task<(AuthResultDto Auth, HttpClient Client)> LinkDeviceAsync(AuthResultDto existing)
    {
        var auth = await TestFlows.LinkSecondDeviceAsync(_factory, existing);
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
            new CreateAttachmentRequest(auth.UserId, PlainSize, groupId));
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
        var (adminPhone, adminPhoneClient) = await LinkDeviceAsync(admin);
        var (bob, bobClient) = await NewUserAsync();
        var (bobTablet, bobTabletClient) = await LinkDeviceAsync(bob);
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

    /// <summary>
    /// BUG-04: 1:1 media is not tied to one device. Every device of the contact and every other
    /// device of the sender may download; the blob is deleted once every device of the contact AND
    /// (Phase 3 round 1) every other device of the sender present at send time is done. A device
    /// linked after the send, the sending device and a stranger cannot keep it alive.
    /// </summary>
    [Fact]
    public async Task OneToOne_AllRecipientAndOwnDevicesDownload_DeletedWhenAllDone()
    {
        var (sender, senderClient) = await NewUserAsync();
        var (_, senderTabletClient) = await LinkDeviceAsync(sender);
        var (recipient, recipientClient) = await NewUserAsync();
        var (_, recipientTabletClient) = await LinkDeviceAsync(recipient);
        var (_, strangerClient) = await NewUserAsync();

        var create = await senderClient.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(recipient.UserId, PlainSize, null));
        create.EnsureSuccessStatusCode();
        var created = (await create.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;
        var cipher = new byte[PlainSize + AttachmentOptions.GcmTagBytes];
        RandomNumberGenerator.Fill(cipher);
        await senderClient.PutAsync($"/v1/attachments/{created.AttachmentId}/chunks/0", new ByteArrayContent(cipher));
        await senderClient.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null);
        var id = created.AttachmentId;

        // Tracked: the contact's phone + tablet and the sender's tablet (never the sending phone).
        Assert.Equal(3, (await TrackedAsync(id)).Count);
        Assert.Equal(HttpStatusCode.Forbidden, (await strangerClient.GetAsync($"/v1/attachments/{id}/chunks/0")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await senderClient.GetAsync($"/v1/attachments/{id}/chunks/0")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await strangerClient.PostAsync($"/v1/attachments/{id}/download-complete", null)).StatusCode);

        // A device of the contact linked after the send may fetch it but does not hold it alive.
        var (_, lateClient) = await LinkDeviceAsync(recipient);
        (await lateClient.GetAsync($"/v1/attachments/{id}/chunks/0")).EnsureSuccessStatusCode();
        Assert.Equal(HttpStatusCode.NoContent, (await lateClient.PostAsync($"/v1/attachments/{id}/download-complete", null)).StatusCode);
        Assert.True(await ExistsAsync(id));

        foreach (var c in new[] { recipientClient, recipientTabletClient })
        {
            var dl = await c.GetAsync($"/v1/attachments/{id}/chunks/0");
            dl.EnsureSuccessStatusCode();
            Assert.Equal(cipher, await dl.Content.ReadAsByteArrayAsync());
            Assert.Equal(HttpStatusCode.NoContent, (await c.PostAsync($"/v1/attachments/{id}/download-complete", null)).StatusCode);
        }
        // Phase 3 round 1: the sender's own tablet shows sent media too, so the blob waits for it.
        Assert.True(await ExistsAsync(id));
        var own = await senderTabletClient.GetAsync($"/v1/attachments/{id}/chunks/0");
        own.EnsureSuccessStatusCode();
        Assert.Equal(cipher, await own.Content.ReadAsByteArrayAsync());
        Assert.Equal(HttpStatusCode.NoContent, (await senderTabletClient.PostAsync($"/v1/attachments/{id}/download-complete", null)).StatusCode);
        Assert.False(await ExistsAsync(id));
    }

    /// <summary>
    /// Phase 3 round 1: with no other own device, 1:1 media is tracked for the contact only
    /// (the sending device never holds its own upload alive).
    /// </summary>
    [Fact]
    public async Task OneToOne_SingleDeviceSender_TracksOnlyContactDevices()
    {
        var (_, senderClient) = await NewUserAsync();
        var (recipient, recipientClient) = await NewUserAsync();
        var create = await senderClient.PostAsJsonAsync(
            "/v1/attachments",
            new CreateAttachmentRequest(recipient.UserId, PlainSize, null));
        create.EnsureSuccessStatusCode();
        var created = (await create.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;
        var cipher = new byte[PlainSize + AttachmentOptions.GcmTagBytes];
        RandomNumberGenerator.Fill(cipher);
        await senderClient.PutAsync($"/v1/attachments/{created.AttachmentId}/chunks/0", new ByteArrayContent(cipher));
        await senderClient.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null);
        var tracked = await TrackedAsync(created.AttachmentId);
        Assert.Equal(recipient.UserId, Assert.Single(tracked).UserId);
        (await recipientClient.GetAsync($"/v1/attachments/{created.AttachmentId}/chunks/0")).EnsureSuccessStatusCode();
        Assert.Equal(HttpStatusCode.NoContent, (await recipientClient.PostAsync($"/v1/attachments/{created.AttachmentId}/download-complete", null)).StatusCode);
        Assert.False(await ExistsAsync(created.AttachmentId));
    }

    [Fact]
    public async Task OneToOne_RequiresAnotherUserWithADevice()
    {
        var (sender, senderClient) = await NewUserAsync();
        var self = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(sender.UserId, PlainSize, null));
        Assert.Equal(HttpStatusCode.BadRequest, self.StatusCode);
        var none = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(null, PlainSize, null));
        Assert.Equal(HttpStatusCode.BadRequest, none.StatusCode);
        var ghost = await senderClient.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(Guid.NewGuid(), PlainSize, null));
        Assert.Equal(HttpStatusCode.NotFound, ghost.StatusCode);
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
