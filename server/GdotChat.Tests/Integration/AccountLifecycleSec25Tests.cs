using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using GdotChat.Api.Middleware;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Security;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Background;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Infrastructure.Storage;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-25: integration tests against real PostgreSQL verifying durable transactional outbox
/// enqueueing during account deletion, immediate best-effort drain, exponential backoff retries,
/// idempotent handling of already-missing objects, and crash-after-commit recovery.
/// </summary>
[Collection("Integration")]
public sealed class AccountLifecycleSec25Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public AccountLifecycleSec25Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static string UniqueUsername(string prefix) =>
        $"{prefix}_{Guid.NewGuid():N}"[..24].ToLowerInvariant();

    private WebApplicationFactory<Program> CreateHostWithStorage(ControllableAttachmentStorage storage) =>
        _factory.WithWebHostBuilder(builder =>
        {
            builder.ConfigureTestServices(services =>
            {
                var storageDescriptors = services
                    .Where(d => d.ServiceType == typeof(IAttachmentStorage))
                    .ToList();
                foreach (var d in storageDescriptors)
                    services.Remove(d);
                services.AddSingleton<IAttachmentStorage>(storage);

                // Remove the periodic worker so tests control retry timing deterministically.
                var workerDescriptors = services
                    .Where(d => d.ServiceType == typeof(IHostedService)
                        && d.ImplementationType == typeof(PendingObjectDeletionWorker))
                    .ToList();
                foreach (var d in workerDescriptors)
                    services.Remove(d);
            });
        });

    private static HttpClient CreateVersionedClient(WebApplicationFactory<Program> host, string? bearerToken = null)
    {
        var client = host.CreateClient();
        client.DefaultRequestHeaders.Remove(ClientVersionGateMiddleware.HeaderName);
        client.DefaultRequestHeaders.Add(
            ClientVersionGateMiddleware.HeaderName,
            GdotChatWebApplicationFactory.CurrentClientVersion);
        if (!string.IsNullOrEmpty(bearerToken))
            client.SetBearer(bearerToken);
        return client;
    }

    private static async Task<HttpResponseMessage> DeleteWithBodyAsync(HttpClient client, DeleteAccountRequest body)
    {
        using var req = new HttpRequestMessage(HttpMethod.Delete, "/v1/accounts/me")
        {
            Content = JsonContent.Create(body),
        };
        return await client.SendAsync(req);
    }

    private static async Task<DeleteAccountRequest> SignedDeleteRequestAsync(
        WebApplicationFactory<Program> host,
        AuthResultDto auth,
        string confirmUsername)
    {
        var (_, phone) = HttpClientExtensions.KitFor(auth.DeviceId);
        using var anon = CreateVersionedClient(host);
        var ch = await ChallengeKit.ChallengeAsync(anon, auth.DeviceId);
        var msg = AccountDeleteChallengeMessage.Build(
            Convert.FromBase64String(ch.NonceBase64),
            auth.UserId,
            auth.DeviceId,
            ch.Origin,
            ch.IssuedAtMs);
        return new DeleteAccountRequest(
            confirmUsername,
            ch.ChallengeId,
            ch.NonceBase64,
            Convert.ToBase64String(SignedPreKeySignature.Sign(phone.IdentityPrivate, msg)),
            Convert.ToBase64String(phone.SignP256(msg)));
    }

    private static async Task<(Guid HistoryBlobId, Guid AttachmentId)> SeedUserMediaAsync(
        IServiceProvider services,
        ControllableAttachmentStorage storage,
        Guid userId,
        Guid deviceId)
    {
        var historyBlobId = Guid.NewGuid();
        var attachmentId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        using var scope = services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        db.HistoryBlobs.Add(new HistoryBlob
        {
            Id = historyBlobId,
            UserId = userId,
            SenderDeviceId = deviceId,
            RecipientDeviceId = deviceId,
            SizeBytes = 10,
            ChunkSizeBytes = 10,
            ChunkCount = 1,
            Status = AttachmentStatus.Ready,
            CreatedAt = now,
            ExpiresAt = now.AddHours(24),
        });
        await storage.PutChunkAsync(historyBlobId, 0, new MemoryStream(new byte[10]), 10);

        db.Attachments.Add(new Attachment
        {
            Id = attachmentId,
            SenderDeviceId = deviceId,
            RecipientUserId = userId,
            PlainSizeBytes = 12,
            ChunkSizeBytes = 12,
            ChunkCount = 1,
            Status = AttachmentStatus.Ready,
            CreatedAt = now,
            ExpiresAt = now.AddHours(24),
        });
        await storage.PutChunkAsync(attachmentId, 0, new MemoryStream(new byte[12]), 12);

        await db.SaveChangesAsync();
        return (historyBlobId, attachmentId);
    }

    [Fact]
    public void ComputeBackoff_AndTruncateError_FollowExpectedScheduleAndCap()
    {
        Assert.Equal(TimeSpan.FromMinutes(1), PendingObjectDeletionProcessor.ComputeBackoff(0));
        Assert.Equal(TimeSpan.FromMinutes(1), PendingObjectDeletionProcessor.ComputeBackoff(1));
        Assert.Equal(TimeSpan.FromMinutes(5), PendingObjectDeletionProcessor.ComputeBackoff(2));
        Assert.Equal(TimeSpan.FromMinutes(15), PendingObjectDeletionProcessor.ComputeBackoff(3));
        Assert.Equal(TimeSpan.FromHours(1), PendingObjectDeletionProcessor.ComputeBackoff(4));
        Assert.Equal(TimeSpan.FromHours(6), PendingObjectDeletionProcessor.ComputeBackoff(5));
        Assert.Equal(TimeSpan.FromHours(6), PendingObjectDeletionProcessor.ComputeBackoff(20));

        var hugeMessage = new string('x', 1200);
        var truncated = PendingObjectDeletionProcessor.TruncateError(new IOException(hugeMessage));
        Assert.Equal(PendingObjectDeletionProcessor.MaxErrorLength, truncated.Length);
        Assert.StartsWith("IOException: ", truncated, StringComparison.Ordinal);

        Assert.Equal("InvalidOperationException", PendingObjectDeletionProcessor.TruncateError(new InvalidOperationException("")));
    }

    [Fact]
    public async Task DeleteMe_HappyPath_DeletesHistoryAndAttachmentObjects_AndLeavesOutboxEmpty()
    {
        var storage = new ControllableAttachmentStorage();
        using var host = CreateHostWithStorage(storage);
        using var setup = CreateVersionedClient(host);

        var username = UniqueUsername("s25happy");
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var (histId, attId) = await SeedUserMediaAsync(host.Services, storage, auth.UserId, auth.DeviceId);

        Assert.True(await storage.ChunkExistsAsync(histId, 0));
        Assert.True(await storage.ChunkExistsAsync(attId, 0));

        using var client = CreateVersionedClient(host, auth.AccessToken);
        var res = await DeleteWithBodyAsync(client, await SignedDeleteRequestAsync(host, auth, username));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var payload = await res.Content.ReadFromJsonAsync<DeleteAccountResponse>();
        Assert.NotNull(payload);
        Assert.True(payload!.Deleted);

        Assert.False(await storage.ChunkExistsAsync(histId, 0));
        Assert.False(await storage.ChunkExistsAsync(attId, 0));

        using var scope = host.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Empty(await db.PendingObjectDeletions.Where(p => p.ObjectId == histId || p.ObjectId == attId).ToListAsync());
    }

    [Fact]
    public async Task DeleteMe_TransientStorageOutage_Returns200_RemovesDbRows_AndQueuesOnlyFailedObjectsWithErrorAndBackoff()
    {
        var storage = new ControllableAttachmentStorage();
        using var host = CreateHostWithStorage(storage);
        using var setup = CreateVersionedClient(host);

        var username = UniqueUsername("s25outage");
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var (histId, attId) = await SeedUserMediaAsync(host.Services, storage, auth.UserId, auth.DeviceId);

        // Simulate partial outage: attachment succeeds, history blob fails with an oversized error.
        var longErr = "RustFS timeout: " + new string('E', 900);
        storage.FailWith[histId] = new IOException(longErr);

        var before = DateTimeOffset.UtcNow;
        using var client = CreateVersionedClient(host, auth.AccessToken);
        var res = await DeleteWithBodyAsync(client, await SignedDeleteRequestAsync(host, auth, username));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        // Succeeded object is deleted from storage; failed object is still present in storage.
        Assert.False(await storage.ChunkExistsAsync(attId, 0));
        Assert.True(await storage.ChunkExistsAsync(histId, 0));

        using var scope = host.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        try
        {
            // DB metadata rows are permanently deleted.
            var user = await db.Users.AsNoTracking().SingleAsync(u => u.Id == auth.UserId);
            Assert.True(user.IsDeleted);
            Assert.False(await db.HistoryBlobs.AnyAsync(h => h.Id == histId));
            Assert.False(await db.Attachments.AnyAsync(a => a.Id == attId));

            // Only the failed object remains queued in pending_object_deletions.
            Assert.False(await db.PendingObjectDeletions.AnyAsync(p => p.ObjectId == attId));
            var queued = await db.PendingObjectDeletions.AsNoTracking().SingleAsync(p => p.ObjectId == histId);
            Assert.Equal(1, queued.ChunkCount);
            Assert.Equal("account_delete_history_blob", queued.Reason);
            Assert.Equal(1, queued.Attempts);
            Assert.True(queued.NextRetryAt >= before + TimeSpan.FromSeconds(50));
            Assert.NotNull(queued.LastError);
            Assert.Equal(PendingObjectDeletionProcessor.MaxErrorLength, queued.LastError!.Length);
            Assert.Contains("RustFS timeout:", queued.LastError, StringComparison.Ordinal);
        }
        finally
        {
            await db.PendingObjectDeletions.Where(p => p.ObjectId == histId || p.ObjectId == attId).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task ProcessDueBatchAsync_WhenStorageRecovers_DeletesQueuedObjectsAndEmptiesOutbox()
    {
        var storage = new ControllableAttachmentStorage();
        using var host = CreateHostWithStorage(storage);
        using var setup = CreateVersionedClient(host);

        var username = UniqueUsername("s25recover");
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var (histId, attId) = await SeedUserMediaAsync(host.Services, storage, auth.UserId, auth.DeviceId);

        storage.FailWith[histId] = new IOException("RustFS 503");
        storage.FailWith[attId] = new IOException("RustFS 503");

        using var client = CreateVersionedClient(host, auth.AccessToken);
        var res = await DeleteWithBodyAsync(client, await SignedDeleteRequestAsync(host, auth, username));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.True(await storage.ChunkExistsAsync(histId, 0));
        Assert.True(await storage.ChunkExistsAsync(attId, 0));

        // Storage recovers and the retry window becomes due.
        storage.FailWith.Clear();
        using (var scope = host.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var dueNow = DateTimeOffset.UtcNow.AddSeconds(-1);
            await db.PendingObjectDeletions
                .Where(p => p.ObjectId == histId || p.ObjectId == attId)
                .ExecuteUpdateAsync(s => s.SetProperty(p => p.NextRetryAt, dueNow));

            var processor = scope.ServiceProvider.GetRequiredService<IPendingObjectDeletionProcessor>();
            var result = await processor.ProcessDueBatchAsync();
            Assert.True(result.Deleted >= 2);
            Assert.Equal(0, result.Failed);

            Assert.False(await storage.ChunkExistsAsync(histId, 0));
            Assert.False(await storage.ChunkExistsAsync(attId, 0));
            Assert.Empty(await db.PendingObjectDeletions.Where(p => p.ObjectId == histId || p.ObjectId == attId).ToListAsync());
        }
    }

    [Fact]
    public async Task ProcessDueBatchAsync_OnContinuedFailure_IncrementsAttemptsAndAdvancesBackoff()
    {
        var storage = new ControllableAttachmentStorage();
        using var host = CreateHostWithStorage(storage);

        var objectId = Guid.NewGuid();
        await storage.PutChunkAsync(objectId, 0, new MemoryStream(new byte[8]), 8);
        storage.FailWith[objectId] = new IOException("Still down");

        var now = DateTimeOffset.UtcNow;
        using var scope = host.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var processor = scope.ServiceProvider.GetRequiredService<IPendingObjectDeletionProcessor>();
        try
        {
            db.PendingObjectDeletions.Add(new PendingObjectDeletion
            {
                Id = Guid.NewGuid(),
                ObjectId = objectId,
                ChunkCount = 1,
                Reason = "account_delete_attachment",
                CreatedAt = now,
                Attempts = 1,
                NextRetryAt = now.AddSeconds(-5),
                LastError = "IOException: initial failure",
            });
            await db.SaveChangesAsync();

            var runAt = DateTimeOffset.UtcNow;
            var r2 = await processor.ProcessDueBatchAsync();
            Assert.Equal(1, r2.Failed);

            db.ChangeTracker.Clear();
            var after2 = await db.PendingObjectDeletions.AsNoTracking().SingleAsync(p => p.ObjectId == objectId);
            Assert.Equal(2, after2.Attempts);
            Assert.True(after2.NextRetryAt >= runAt + TimeSpan.FromMinutes(4.5));
            Assert.True(after2.NextRetryAt <= runAt + TimeSpan.FromMinutes(6));
            Assert.Contains("Still down", after2.LastError, StringComparison.Ordinal);

            // Make due again and verify 3rd failure advances to 15m backoff.
            await db.PendingObjectDeletions
                .Where(p => p.ObjectId == objectId)
                .ExecuteUpdateAsync(s => s.SetProperty(p => p.NextRetryAt, DateTimeOffset.UtcNow.AddSeconds(-5)));

            var runAt3 = DateTimeOffset.UtcNow;
            var r3 = await processor.ProcessDueBatchAsync();
            Assert.Equal(1, r3.Failed);

            db.ChangeTracker.Clear();
            var after3 = await db.PendingObjectDeletions.AsNoTracking().SingleAsync(p => p.ObjectId == objectId);
            Assert.Equal(3, after3.Attempts);
            Assert.True(after3.NextRetryAt >= runAt3 + TimeSpan.FromMinutes(14.5));
            Assert.True(after3.NextRetryAt <= runAt3 + TimeSpan.FromMinutes(16));
        }
        finally
        {
            await db.PendingObjectDeletions.Where(p => p.ObjectId == objectId).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task ProcessDueBatchAsync_OnAlreadyMissingObject_RemovesRowIdempotently()
    {
        var storage = new ControllableAttachmentStorage();
        using var host = CreateHostWithStorage(storage);

        var notFoundThrowingId = Guid.NewGuid();
        var alreadyGoneNoOpId = Guid.NewGuid();
        storage.FailWith[notFoundThrowingId] = new FileNotFoundException("NoSuchKey");

        var now = DateTimeOffset.UtcNow;
        using var scope = host.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var processor = scope.ServiceProvider.GetRequiredService<IPendingObjectDeletionProcessor>();
        try
        {
            db.PendingObjectDeletions.AddRange(
                new PendingObjectDeletion
                {
                    Id = Guid.NewGuid(),
                    ObjectId = notFoundThrowingId,
                    ChunkCount = 2,
                    Reason = "account_delete_attachment",
                    CreatedAt = now,
                    Attempts = 1,
                    NextRetryAt = now.AddSeconds(-5),
                },
                new PendingObjectDeletion
                {
                    Id = Guid.NewGuid(),
                    ObjectId = alreadyGoneNoOpId,
                    ChunkCount = 1,
                    Reason = "account_delete_history_blob",
                    CreatedAt = now,
                    Attempts = 0,
                    NextRetryAt = now.AddSeconds(-5),
                });
            await db.SaveChangesAsync();

            var result = await processor.ProcessDueBatchAsync();
            Assert.True(result.Deleted >= 2);
            Assert.Equal(0, result.Failed);
            Assert.Empty(await db.PendingObjectDeletions
                .Where(p => p.ObjectId == notFoundThrowingId || p.ObjectId == alreadyGoneNoOpId)
                .ToListAsync());
        }
        finally
        {
            await db.PendingObjectDeletions
                .Where(p => p.ObjectId == notFoundThrowingId || p.ObjectId == alreadyGoneNoOpId)
                .ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task ProcessDueBatchAsync_CrashAfterCommitSimulation_DrainsDirectlyEnqueuedRow()
    {
        var storage = new ControllableAttachmentStorage();
        using var host = CreateHostWithStorage(storage);

        var orphanedId = Guid.NewGuid();
        await storage.PutChunkAsync(orphanedId, 0, new MemoryStream(new byte[16]), 16);
        await storage.PutChunkAsync(orphanedId, 1, new MemoryStream(new byte[16]), 16);
        Assert.True(await storage.ChunkExistsAsync(orphanedId, 0));
        Assert.True(await storage.ChunkExistsAsync(orphanedId, 1));

        using var scope = host.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var processor = scope.ServiceProvider.GetRequiredService<IPendingObjectDeletionProcessor>();
        try
        {
            // Simulate a row committed atomically just before a process crash (Attempts == 0, due immediately).
            db.PendingObjectDeletions.Add(new PendingObjectDeletion
            {
                Id = Guid.NewGuid(),
                ObjectId = orphanedId,
                ChunkCount = 2,
                Reason = "account_delete_history_blob",
                CreatedAt = DateTimeOffset.UtcNow,
                Attempts = 0,
                NextRetryAt = DateTimeOffset.UtcNow.AddSeconds(-1),
            });
            await db.SaveChangesAsync();

            var result = await processor.ProcessDueBatchAsync();
            Assert.True(result.Deleted >= 1);
            Assert.Equal(0, result.Failed);

            Assert.False(await storage.ChunkExistsAsync(orphanedId, 0));
            Assert.False(await storage.ChunkExistsAsync(orphanedId, 1));
            Assert.False(await db.PendingObjectDeletions.AnyAsync(p => p.ObjectId == orphanedId));
        }
        finally
        {
            await db.PendingObjectDeletions.Where(p => p.ObjectId == orphanedId).ExecuteDeleteAsync();
        }
    }

    [Fact]
    public async Task Migration_CreatesPendingObjectDeletionsTable_WithUniqueObjectIdConstraint()
    {
        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        var objectId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;
        try
        {
            db.PendingObjectDeletions.Add(new PendingObjectDeletion
            {
                Id = Guid.NewGuid(),
                ObjectId = objectId,
                ChunkCount = 1,
                Reason = "account_delete_attachment",
                CreatedAt = now,
                Attempts = 0,
                NextRetryAt = now.AddHours(1),
            });
            await db.SaveChangesAsync();

            db.PendingObjectDeletions.Add(new PendingObjectDeletion
            {
                Id = Guid.NewGuid(),
                ObjectId = objectId,
                ChunkCount = 1,
                Reason = "account_delete_attachment",
                CreatedAt = now,
                Attempts = 0,
                NextRetryAt = now.AddHours(1),
            });
            await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
        }
        finally
        {
            db.ChangeTracker.Clear();
            await db.PendingObjectDeletions.Where(p => p.ObjectId == objectId).ExecuteDeleteAsync();
        }
    }

    private sealed class ControllableAttachmentStorage : IAttachmentStorage
    {
        private readonly InMemoryAttachmentStorage _inner = new();
        public ConcurrentDictionary<Guid, Exception> FailWith { get; } = new();

        public Task PutChunkAsync(Guid attachmentId, int chunkIndex, Stream ciphertext, long sizeBytes, CancellationToken ct = default) =>
            _inner.PutChunkAsync(attachmentId, chunkIndex, ciphertext, sizeBytes, ct);

        public Task GetChunkAsync(Guid attachmentId, int chunkIndex, Stream destination, CancellationToken ct = default) =>
            _inner.GetChunkAsync(attachmentId, chunkIndex, destination, ct);

        public Task<bool> ChunkExistsAsync(Guid attachmentId, int chunkIndex, CancellationToken ct = default) =>
            _inner.ChunkExistsAsync(attachmentId, chunkIndex, ct);

        public Task<long?> GetChunkSizeAsync(Guid attachmentId, int chunkIndex, CancellationToken ct = default) =>
            _inner.GetChunkSizeAsync(attachmentId, chunkIndex, ct);

        public Task<IReadOnlyList<StoredChunkInfo>> ListChunksAsync(Guid attachmentId, int chunkCount, CancellationToken ct = default) =>
            _inner.ListChunksAsync(attachmentId, chunkCount, ct);

        public Task DeleteAttachmentAsync(Guid attachmentId, int chunkCount, CancellationToken ct = default)
        {
            if (FailWith.TryGetValue(attachmentId, out var ex))
                throw ex;
            return _inner.DeleteAttachmentAsync(attachmentId, chunkCount, ct);
        }
    }
}
