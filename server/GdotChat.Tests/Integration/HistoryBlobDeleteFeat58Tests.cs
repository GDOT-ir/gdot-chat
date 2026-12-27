using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Integration;

/// <summary>
/// FEAT-58: an immediate history-blob delete (sender/recipient DELETE or recipient download-complete)
/// must not drop the DB row when object storage fails, so the expiry purge can retry later instead of
/// orphaning encrypted chunks. Fresh accounts and blobs per test.
/// </summary>
[Collection("Integration")]
public sealed class HistoryBlobDeleteFeat58Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public HistoryBlobDeleteFeat58Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private sealed class FaultyStorage : IAttachmentStorage
    {
        public HashSet<Guid> FailIds { get; } = new();
        public Exception Failure { get; set; } = new IOException("Simulated transient object-storage failure");

        public Task PutChunkAsync(Guid attachmentId, int chunkIndex, Stream ciphertext, long sizeBytes, CancellationToken ct = default) => Task.CompletedTask;
        public Task GetChunkAsync(Guid attachmentId, int chunkIndex, Stream destination, CancellationToken ct = default) => Task.CompletedTask;
        public Task<bool> ChunkExistsAsync(Guid attachmentId, int chunkIndex, CancellationToken ct = default) => Task.FromResult(false);
        public Task<long?> GetChunkSizeAsync(Guid attachmentId, int chunkIndex, CancellationToken ct = default) => Task.FromResult<long?>(null);
        public Task<IReadOnlyList<StoredChunkInfo>> ListChunksAsync(Guid attachmentId, int chunkCount, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<StoredChunkInfo>>([]);

        public Task DeleteAttachmentAsync(Guid attachmentId, int chunkCount, CancellationToken ct = default)
        {
            if (FailIds.Contains(attachmentId)) throw Failure;
            return Task.CompletedTask;
        }
    }

    private async Task<(AuthResultDto Phone, AuthResultDto Tablet, Guid BlobId)> SeedBlobAsync()
    {
        var phone = await _factory.CreateClient().RegisterAsync();
        var tablet = await TestFlows.LinkSecondDeviceAsync(_factory, phone);
        var id = Guid.NewGuid();
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        db.Set<HistoryBlob>().Add(new HistoryBlob
        {
            Id = id,
            UserId = phone.UserId,
            SenderDeviceId = phone.DeviceId,
            RecipientDeviceId = tablet.DeviceId,
            SizeBytes = 64,
            ChunkSizeBytes = 4096,
            ChunkCount = 1,
            Status = AttachmentStatus.Ready,
            CreatedAt = DateTimeOffset.UtcNow,
            ExpiresAt = DateTimeOffset.UtcNow.AddHours(12),
        });
        await db.SaveChangesAsync();
        return (phone, tablet, id);
    }

    private static HistoryBlobService Service(DbContext db, IAttachmentStorage storage) =>
        new(db, storage, Options.Create(new HistoryBlobOptions()), NullLogger<HistoryBlobService>.Instance);

    private async Task<bool> RowExistsAsync(Guid id)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<DbContext>().Set<HistoryBlob>().AnyAsync(b => b.Id == id);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TransientStorageFailure_KeepsRow_ThenExpiryPurgeRetriesAfterRecovery(bool downloadComplete)
    {
        var (_, tablet, id) = await SeedBlobAsync();
        var storage = new FaultyStorage();
        storage.FailIds.Add(id);

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var svc = Service(scope.ServiceProvider.GetRequiredService<DbContext>(), storage);
            if (downloadComplete) await svc.DownloadCompleteAsync(tablet.DeviceId, id);
            else await svc.DeleteAsync(tablet.DeviceId, id);
        }
        Assert.True(await RowExistsAsync(id), "row must stay while storage deletion failed");

        // Expire it; storage still failing -> still kept.
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            var row = await db.Set<HistoryBlob>().AsTracking().SingleAsync(b => b.Id == id);
            row.ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-1);
            await db.SaveChangesAsync();
            await Service(db, storage).PurgeExpiredAsync();
        }
        Assert.True(await RowExistsAsync(id));

        // Storage recovers -> purge removes the row.
        storage.FailIds.Clear();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            await Service(scope.ServiceProvider.GetRequiredService<DbContext>(), storage).PurgeExpiredAsync();
        }
        Assert.False(await RowExistsAsync(id));
    }

    [Fact]
    public async Task StorageReportsObjectMissing_RemovesRow()
    {
        var (phone, _, id) = await SeedBlobAsync();
        var storage = new FaultyStorage { Failure = new FileNotFoundException("gone") };
        storage.FailIds.Add(id);
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            await Service(scope.ServiceProvider.GetRequiredService<DbContext>(), storage).DeleteAsync(phone.DeviceId, id);
        }
        Assert.False(await RowExistsAsync(id));
    }

    [Fact]
    public async Task RetryAfterTransientFailure_RemovesRowOnceStorageSucceeds()
    {
        var (phone, _, id) = await SeedBlobAsync();
        var storage = new FaultyStorage();
        storage.FailIds.Add(id);
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            await Service(scope.ServiceProvider.GetRequiredService<DbContext>(), storage).DeleteAsync(phone.DeviceId, id);
        }
        Assert.True(await RowExistsAsync(id));

        storage.FailIds.Clear();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            await Service(scope.ServiceProvider.GetRequiredService<DbContext>(), storage).DeleteAsync(phone.DeviceId, id);
        }
        Assert.False(await RowExistsAsync(id));
    }

    [Fact]
    public async Task HttpDelete_WithHealthyStorage_RemovesRowAndChunks()
    {
        var phone = await _factory.CreateClient().RegisterAsync();
        var tablet = await TestFlows.LinkSecondDeviceAsync(_factory, phone);
        using var p = TestFlows.ClientFor(_factory, phone);
        using var tab = TestFlows.ClientFor(_factory, tablet);
        var r = await p.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(tablet.DeviceId, 16));
        Assert.Equal(HttpStatusCode.Created, r.StatusCode);
        var created = (await r.Content.ReadFromJsonAsync<CreateHistoryBlobResponse>())!;
        var content = new ByteArrayContent(RandomNumberGenerator.GetBytes(16));
        content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/octet-stream");
        Assert.Equal(HttpStatusCode.NoContent, (await p.PutAsync($"/v1/history-blobs/{created.BlobId}/chunks/0", content)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await tab.DeleteAsync($"/v1/history-blobs/{created.BlobId}")).StatusCode);
        Assert.False(await RowExistsAsync(created.BlobId));
        await using var scope = _factory.Services.CreateAsyncScope();
        Assert.False(await scope.ServiceProvider.GetRequiredService<IAttachmentStorage>().ChunkExistsAsync(created.BlobId, 0));
    }
}
