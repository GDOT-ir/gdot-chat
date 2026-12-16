using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Phase 3 round 1b: the chat-history relay (/v1/history-blobs). Only an active device may create a
/// segment, only for ANOTHER active device of the same account; only the creator uploads, only the
/// named recipient downloads; download-complete deletes at once; leftovers are purged after the
/// TTL. Every test registers its own accounts and devices.
/// </summary>
[Collection("Integration")]
public sealed class HistoryBlobTests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    private readonly GdotChatWebApplicationFactory _factory;

    public HistoryBlobTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private int ChunkSize => _factory.Services.GetRequiredService<IOptions<HistoryBlobOptions>>().Value.ChunkSizeBytes;

    private static ByteArrayContent Bytes(byte[] b)
    {
        var c = new ByteArrayContent(b);
        c.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        return c;
    }

    private static async Task<CreateHistoryBlobResponse> CreateOkAsync(HttpClient c, Guid recipientDeviceId, long size)
    {
        var r = await c.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(recipientDeviceId, size));
        Assert.Equal(HttpStatusCode.Created, r.StatusCode);
        return (await r.Content.ReadFromJsonAsync<CreateHistoryBlobResponse>())!;
    }

    /// <summary>A phone plus a second ACTIVE device of the same account, and a stranger.</summary>
    private async Task<(AuthResultDto Phone, AuthResultDto Tablet, AuthResultDto Stranger)> AccountsAsync()
    {
        var phone = await _factory.CreateClient().RegisterAsync();
        var tablet = await TestFlows.LinkSecondDeviceAsync(_factory, phone);
        var stranger = await _factory.CreateClient().RegisterAsync();
        return (phone, tablet, stranger);
    }

    [Fact]
    public async Task Create_OnlyForAnotherActiveDeviceOfTheSameAccount()
    {
        var (phone, tablet, stranger) = await AccountsAsync();
        using var p = TestFlows.ClientFor(_factory, phone);

        var created = await CreateOkAsync(p, tablet.DeviceId, 100);
        Assert.Equal(1, created.ChunkCount);
        Assert.True(created.ExpiresAt > DateTimeOffset.UtcNow.AddHours(23));
        Assert.True(created.ExpiresAt <= DateTimeOffset.UtcNow.AddHours(24).AddMinutes(1));

        // Another account's device, this device itself, an unknown id: refused.
        Assert.Equal(HttpStatusCode.Forbidden, (await p.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(stranger.DeviceId, 100))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await p.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(phone.DeviceId, 100))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await p.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(Guid.NewGuid(), 100))).StatusCode);
        // Size rules.
        Assert.Equal(HttpStatusCode.BadRequest, (await p.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(tablet.DeviceId, 0))).StatusCode);
        var max = _factory.Services.GetRequiredService<IOptions<HistoryBlobOptions>>().Value.MaxSizeBytes;
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await p.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(tablet.DeviceId, max + 1))).StatusCode);
        // Without a token: 401.
        using var anon = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(tablet.DeviceId, 100))).StatusCode);
    }

    [Fact]
    public async Task PendingDevice_CanNeitherSendNorReceiveHistory()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var t = acct.NextIssuedAt();
        var v2 = acct.SignDsk(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t), a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);
        var aAuth = await ChallengeKit.LoginAsync(_factory, a);
        var bAuth = await ChallengeKit.LoginAsync(_factory, b);
        using var aClient = ChallengeKit.Authed(_factory, aAuth);
        using var bClient = ChallengeKit.Authed(_factory, bAuth);

        // The active phone cannot address the pending one…
        Assert.Equal(HttpStatusCode.Forbidden, (await aClient.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(bAuth.DeviceId, 100))).StatusCode);
        // …and the pending device cannot create or read anything.
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(aAuth.DeviceId, 100))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.GetAsync($"/v1/history-blobs/{Guid.NewGuid()}/chunks/0")).StatusCode);
    }

    [Fact]
    public async Task UploadDownload_OnlyCreatorUploads_OnlyRecipientDownloads_DownloadCompleteDeletes()
    {
        var (phone, tablet, stranger) = await AccountsAsync();
        var third = await TestFlows.LinkSecondDeviceAsync(_factory, phone);
        using var p = TestFlows.ClientFor(_factory, phone);
        using var tab = TestFlows.ClientFor(_factory, tablet);
        using var s = TestFlows.ClientFor(_factory, stranger);
        using var th = TestFlows.ClientFor(_factory, third);

        var size = ChunkSize + 37;
        var data = RandomNumberGenerator.GetBytes(size);
        var created = await CreateOkAsync(p, tablet.DeviceId, size);
        Assert.Equal(2, created.ChunkCount);
        var piece0 = data[..ChunkSize];
        var piece1 = data[ChunkSize..];
        var url = $"/v1/history-blobs/{created.BlobId}";

        // Not ready yet: the recipient gets 409; completing early is refused.
        Assert.Equal(HttpStatusCode.Conflict, (await tab.GetAsync($"{url}/chunks/0")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await p.PutAsync($"{url}/chunks/0", Bytes(piece0))).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await p.PostAsync($"{url}/complete", null)).StatusCode);
        // Only the creator uploads; wrong lengths and indexes are refused.
        Assert.Equal(HttpStatusCode.Forbidden, (await tab.PutAsync($"{url}/chunks/1", Bytes(piece1))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await s.PutAsync($"{url}/chunks/1", Bytes(piece1))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await p.PutAsync($"{url}/chunks/1", Bytes(piece1[..10]))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await p.PutAsync($"{url}/chunks/2", Bytes(piece1))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await p.PutAsync($"{url}/chunks/1", Bytes(piece1))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await p.PutAsync($"{url}/chunks/1", Bytes(piece1))).StatusCode); // retry is fine
        Assert.Equal(HttpStatusCode.NoContent, (await p.PostAsync($"{url}/complete", null)).StatusCode);

        // Nobody but the named recipient downloads: not the creator, another own device or a stranger.
        Assert.Equal(HttpStatusCode.Forbidden, (await p.GetAsync($"{url}/chunks/0")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await th.GetAsync($"{url}/chunks/0")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await s.GetAsync($"{url}/chunks/0")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await th.PostAsync($"{url}/download-complete", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await s.DeleteAsync(url)).StatusCode);

        var got0 = await (await tab.GetAsync($"{url}/chunks/0")).Content.ReadAsByteArrayAsync();
        var got1 = await (await tab.GetAsync($"{url}/chunks/1")).Content.ReadAsByteArrayAsync();
        Assert.Equal(data, got0.Concat(got1).ToArray());

        Assert.Equal(HttpStatusCode.NoContent, (await tab.PostAsync($"{url}/download-complete", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await tab.GetAsync($"{url}/chunks/0")).StatusCode);
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        Assert.False(await db.Set<HistoryBlob>().AnyAsync(b => b.Id == created.BlobId));
        var storage = scope.ServiceProvider.GetRequiredService<IAttachmentStorage>();
        Assert.False(await storage.ChunkExistsAsync(created.BlobId, 0));
        Assert.False(await storage.ChunkExistsAsync(created.BlobId, 1));
    }

    [Fact]
    public async Task Delete_BySenderOrRecipient_AndLimitOfUnfinishedSegments()
    {
        var (phone, tablet, _) = await AccountsAsync();
        using var p = TestFlows.ClientFor(_factory, phone);
        using var tab = TestFlows.ClientFor(_factory, tablet);
        var limit = _factory.Services.GetRequiredService<IOptions<HistoryBlobOptions>>().Value.MaxActivePerDevice;

        var ids = new List<Guid>();
        for (var i = 0; i < limit; i++) ids.Add((await CreateOkAsync(p, tablet.DeviceId, 10)).BlobId);
        Assert.Equal(HttpStatusCode.Conflict, (await p.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(tablet.DeviceId, 10))).StatusCode);

        Assert.Equal(HttpStatusCode.NoContent, (await tab.DeleteAsync($"/v1/history-blobs/{ids[0]}")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await p.DeleteAsync($"/v1/history-blobs/{ids[1]}")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await p.DeleteAsync($"/v1/history-blobs/{ids[1]}")).StatusCode); // already gone
        // Room again for a new one.
        await CreateOkAsync(p, tablet.DeviceId, 10);
    }

    [Fact]
    public async Task ExpiredSegments_AreUnreadable_AndPurged()
    {
        var (phone, tablet, _) = await AccountsAsync();
        using var p = TestFlows.ClientFor(_factory, phone);
        using var tab = TestFlows.ClientFor(_factory, tablet);
        var created = await CreateOkAsync(p, tablet.DeviceId, 8);
        var url = $"/v1/history-blobs/{created.BlobId}";
        Assert.Equal(HttpStatusCode.NoContent, (await p.PutAsync($"{url}/chunks/0", Bytes(RandomNumberGenerator.GetBytes(8)))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await p.PostAsync($"{url}/complete", null)).StatusCode);

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            var row = await db.Set<HistoryBlob>().AsTracking().SingleAsync(b => b.Id == created.BlobId);
            row.ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-1);
            await db.SaveChangesAsync();
        }
        Assert.Equal(HttpStatusCode.NotFound, (await tab.GetAsync($"{url}/chunks/0")).StatusCode);

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var svc = scope.ServiceProvider.GetRequiredService<IHistoryBlobService>();
            Assert.True(await svc.PurgeExpiredAsync() >= 1);
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            Assert.False(await db.Set<HistoryBlob>().AnyAsync(b => b.Id == created.BlobId));
            Assert.False(await scope.ServiceProvider.GetRequiredService<IAttachmentStorage>().ChunkExistsAsync(created.BlobId, 0));
        }
    }

    [Fact]
    public async Task RevokedRecipient_GetsNothingMore()
    {
        var (phone, tablet, _) = await AccountsAsync();
        using var p = TestFlows.ClientFor(_factory, phone);
        using var tab = TestFlows.ClientFor(_factory, tablet);
        var created = await CreateOkAsync(p, tablet.DeviceId, 8);
        var url = $"/v1/history-blobs/{created.BlobId}";
        Assert.Equal(HttpStatusCode.NoContent, (await p.PutAsync($"{url}/chunks/0", Bytes(RandomNumberGenerator.GetBytes(8)))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await p.PostAsync($"{url}/complete", null)).StatusCode);

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            var d = await db.Set<Device>().AsTracking().SingleAsync(x => x.Id == tablet.DeviceId);
            d.State = DeviceState.Revoked;
            await db.SaveChangesAsync();
        }
        var r = await tab.GetAsync($"{url}/chunks/0");
        Assert.True(r.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized, r.StatusCode.ToString());
        // …and the phone can no longer address it.
        Assert.Equal(HttpStatusCode.Forbidden, (await p.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(tablet.DeviceId, 8))).StatusCode);
    }
}
