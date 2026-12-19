using System.Collections.Concurrent;
using System.Diagnostics;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

/// <summary>
/// PERF-03: fair FOR UPDATE SKIP LOCKED claiming, lease recovery, parallel per-peer dispatch,
/// and batched retention purge for <see cref="FederatedOutboxWorker"/> against real Postgres.
/// Each test seeds its own uniquely-named peer domains and parks any unrelated due rows first.
/// </summary>
[Collection("Integration")]
public sealed class FederatedOutboxWorkerTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public FederatedOutboxWorkerTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task ProcessPendingBatch_SlowPeerDoesNotBlockFastPeer_AndPreservesPerPeerFifo()
    {
        var slow = UniqueDomain("slow");
        var fast = UniqueDomain("fast");
        await ParkForeignDueRowsAsync();
        var slowIds = new List<Guid>();
        var fastIds = new List<Guid>();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var baseTime = DateTimeOffset.UtcNow.AddMinutes(-10);
            for (var i = 0; i < 3; i++)
            {
                slowIds.Add(Seed(db, slow, nextAttemptAt: baseTime.AddSeconds(i)));
                fastIds.Add(Seed(db, fast, nextAttemptAt: baseTime.AddSeconds(i)));
            }
            await db.SaveChangesAsync();
        }

        var releaseSlow = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fastDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fastCount = 0;
        var stub = new RecordingHttpClient(async (peer, _) =>
        {
            if (peer == slow)
            {
                await releaseSlow.Task;
                return Ok();
            }
            if (peer == fast && Interlocked.Increment(ref fastCount) == 3) fastDone.TrySetResult();
            return Ok();
        });

        var worker = CreateWorker(stub, new FederationOptions { Enabled = true });
        var run = worker.ProcessPendingBatchAsync();

        // Fast peer finishes all 3 items while the slow peer's first request is still blocked.
        var winner = await Task.WhenAny(fastDone.Task, Task.Delay(TimeSpan.FromSeconds(10)));
        Assert.Same(fastDone.Task, winner);
        Assert.False(run.IsCompleted);
        Assert.Equal(1, stub.Calls.Count(c => c.Peer == slow));
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var fastRows = await db.FederatedOutbox.AsNoTracking().Where(o => fastIds.Contains(o.Id)).ToListAsync();
            // Fast peer results were persisted immediately, before the batch finished.
            Assert.All(fastRows, r => Assert.Equal("delivered", r.Status));
            var slowRows = await db.FederatedOutbox.AsNoTracking().Where(o => slowIds.Contains(o.Id)).ToListAsync();
            Assert.All(slowRows, r => Assert.Equal("processing", r.Status));
            Assert.All(slowRows, r => Assert.NotNull(r.LockedUntil));
        }

        releaseSlow.SetResult();
        await run;

        Assert.Equal(slowIds, stub.Calls.Where(c => c.Peer == slow).Select(c => c.Id).ToList());
        Assert.Equal(fastIds, stub.Calls.Where(c => c.Peer == fast).Select(c => c.Id).ToList());
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var rows = await db.FederatedOutbox.AsNoTracking()
                .Where(o => slowIds.Contains(o.Id) || fastIds.Contains(o.Id)).ToListAsync();
            Assert.Equal(6, rows.Count);
            Assert.All(rows, r =>
            {
                Assert.Equal("delivered", r.Status);
                Assert.Null(r.LockedUntil);
                Assert.NotNull(r.CompletedAt);
                Assert.Equal(1, r.AttemptCount);
            });
        }
    }

    [Fact]
    public async Task ProcessPendingBatch_CapsRowsPerPeer_SoBackedUpPeerCannotStarveOthers()
    {
        var flooded = UniqueDomain("flooded");
        var quiet = UniqueDomain("quiet");
        await ParkForeignDueRowsAsync();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            // Flooded peer's rows are all older, so plain ORDER BY NextAttemptAt LIMIT 10 would starve "quiet".
            var old = DateTimeOffset.UtcNow.AddHours(-1);
            for (var i = 0; i < 15; i++) Seed(db, flooded, nextAttemptAt: old.AddSeconds(i));
            for (var i = 0; i < 3; i++) Seed(db, quiet, nextAttemptAt: DateTimeOffset.UtcNow.AddSeconds(-1));
            await db.SaveChangesAsync();
        }

        var stub = new RecordingHttpClient((_, _) => Task.FromResult(Ok()));
        var worker = CreateWorker(stub, new FederationOptions
        {
            Enabled = true,
            OutboxBatchSize = 10,
            OutboxMaxPerPeerPerBatch = 5,
        });

        var processed = await worker.ProcessPendingBatchAsync();

        Assert.Equal(8, processed);
        Assert.Equal(5, stub.Calls.Count(c => c.Peer == flooded));
        Assert.Equal(3, stub.Calls.Count(c => c.Peer == quiet));
        await using var verify = _factory.Services.CreateAsyncScope();
        var vdb = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(10, await vdb.FederatedOutbox.CountAsync(o => o.TargetServerDomain == flooded && o.Status == "pending"));
        Assert.Equal(0, await vdb.FederatedOutbox.CountAsync(o => o.TargetServerDomain == quiet && o.Status != "delivered"));
    }

    [Fact]
    public async Task ProcessPendingBatch_ConcurrentReplicas_NeverSendTheSameRowTwice()
    {
        var domains = Enumerable.Range(0, 5).Select(i => UniqueDomain($"replica{i}")).ToArray();
        await ParkForeignDueRowsAsync();
        var ids = new List<Guid>();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            for (var i = 0; i < 10; i++) ids.Add(Seed(db, domains[i % domains.Length]));
            await db.SaveChangesAsync();
        }

        // Both replicas share one recorder; a small delay widens the race window.
        var stub = new RecordingHttpClient(async (_, _) =>
        {
            await Task.Delay(20);
            return Ok();
        });
        var opts = new FederationOptions { Enabled = true, OutboxBatchSize = 50, OutboxMaxPerPeerPerBatch = 10 };
        var replicaA = CreateWorker(stub, opts);
        var replicaB = CreateWorker(stub, opts);

        var startGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var runs = Enumerable.Range(0, 4).Select(i => Task.Run(async () =>
        {
            await startGate.Task;
            return await (i % 2 == 0 ? replicaA : replicaB).ProcessPendingBatchAsync();
        })).ToArray();
        startGate.SetResult();
        var counts = await Task.WhenAll(runs);

        var sent = stub.Calls.Where(c => ids.Contains(c.Id)).Select(c => c.Id).ToList();
        Assert.Equal(10, sent.Count);
        Assert.Equal(10, sent.Distinct().Count());
        Assert.Equal(10, counts.Sum());
        await using var verify = _factory.Services.CreateAsyncScope();
        var vdb = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(10, await vdb.FederatedOutbox.CountAsync(o => ids.Contains(o.Id) && o.Status == "delivered" && o.AttemptCount == 1));
    }

    [Fact]
    public async Task ProcessPendingBatch_ReclaimsExpiredLeases_AndLeavesActiveLeasesAlone()
    {
        var peer = UniqueDomain("lease");
        await ParkForeignDueRowsAsync();
        Guid expiredId, activeId;
        var activeLease = DateTimeOffset.UtcNow.AddSeconds(60);
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            expiredId = Seed(db, peer, status: "processing", lockedUntil: DateTimeOffset.UtcNow.AddSeconds(-1));
            activeId = Seed(db, peer, status: "processing", lockedUntil: activeLease);
            await db.SaveChangesAsync();
        }

        var stub = new RecordingHttpClient((_, _) => Task.FromResult(Ok()));
        var worker = CreateWorker(stub, new FederationOptions { Enabled = true });

        Assert.Equal(1, await worker.ProcessPendingBatchAsync());
        Assert.Equal(new[] { expiredId }, stub.Calls.Select(c => c.Id).Where(id => id == expiredId || id == activeId).ToArray());

        await using var verify = _factory.Services.CreateAsyncScope();
        var vdb = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        var expired = await vdb.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == expiredId);
        Assert.Equal("delivered", expired.Status);
        Assert.Null(expired.LockedUntil);
        Assert.NotNull(expired.CompletedAt);
        var active = await vdb.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == activeId);
        Assert.Equal("processing", active.Status);
        Assert.Equal(0, active.AttemptCount);
        Assert.NotNull(active.LockedUntil);
        Assert.True(Math.Abs((active.LockedUntil!.Value - activeLease).TotalMilliseconds) < 1);
    }

    [Fact]
    public async Task ProcessPendingBatch_RetryableFailureReleasesLease_NonRetryableAndExpiredDeadLetter()
    {
        var retry = UniqueDomain("retry");
        var reject = UniqueDomain("reject");
        var stale = UniqueDomain("stale");
        await ParkForeignDueRowsAsync();
        Guid retryId, rejectId, staleId;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            retryId = Seed(db, retry);
            rejectId = Seed(db, reject);
            staleId = Seed(db, stale, expiresAt: DateTimeOffset.UtcNow.AddMinutes(-1));
            await db.SaveChangesAsync();
        }

        var stub = new RecordingHttpClient((peer, _) => Task.FromResult(peer == retry
            ? new S2SHttpResult(false, 503, string.Empty, "peer down")
            : new S2SHttpResult(false, 403, string.Empty, "forbidden")));
        var worker = CreateWorker(stub, new FederationOptions { Enabled = true });
        var before = DateTimeOffset.UtcNow;
        await worker.ProcessPendingBatchAsync();

        Assert.DoesNotContain(stub.Calls, c => c.Id == staleId);
        await using var verify = _factory.Services.CreateAsyncScope();
        var vdb = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        var r = await vdb.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == retryId);
        Assert.Equal("pending", r.Status);
        Assert.Null(r.LockedUntil);
        Assert.Null(r.CompletedAt);
        Assert.Equal(1, r.AttemptCount);
        Assert.Equal("peer down", r.LastError);
        Assert.True(r.NextAttemptAt >= before.AddSeconds(4));
        var j = await vdb.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == rejectId);
        Assert.Equal("dead_letter", j.Status);
        Assert.NotNull(j.CompletedAt);
        Assert.Null(j.LockedUntil);
        var s = await vdb.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == staleId);
        Assert.Equal("dead_letter", s.Status);
        Assert.Equal("Outbox item expired before delivery.", s.LastError);
        Assert.Equal(0, s.AttemptCount);
        Assert.NotNull(s.CompletedAt);
    }

    [Fact]
    public async Task ProcessPendingBatch_CancelledBeforeDispatch_ReturnsClaimedRowsToPending()
    {
        var peer = UniqueDomain("cancel");
        await ParkForeignDueRowsAsync();
        var ids = new List<Guid>();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            for (var i = 0; i < 3; i++) ids.Add(Seed(db, peer, nextAttemptAt: DateTimeOffset.UtcNow.AddSeconds(-10 + i)));
            await db.SaveChangesAsync();
        }

        using var cts = new CancellationTokenSource();
        var stub = new RecordingHttpClient((_, _) =>
        {
            cts.Cancel(); // shutdown begins during the first send
            return Task.FromResult(Ok());
        });
        var worker = CreateWorker(stub, new FederationOptions { Enabled = true });
        await worker.ProcessPendingBatchAsync(cts.Token);

        await using var verify = _factory.Services.CreateAsyncScope();
        var vdb = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        var rows = await vdb.FederatedOutbox.AsNoTracking().Where(o => ids.Contains(o.Id)).ToListAsync();
        Assert.Equal("delivered", rows.Single(o => o.Id == ids[0]).Status);
        Assert.All(rows.Where(o => o.Id != ids[0]), o =>
        {
            Assert.Equal("pending", o.Status);
            Assert.Null(o.LockedUntil);
            Assert.Equal(0, o.AttemptCount);
        });
    }

    [Fact]
    public async Task PurgeCompletedAsync_DeletesOldCompletedRowsInBatches_AndKeepsRecentAndPending()
    {
        var peer = UniqueDomain("purge");
        var old = DateTimeOffset.UtcNow.AddDays(-10);
        var oldIds = new List<Guid>();
        var keepIds = new List<Guid>();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            for (var i = 0; i < 3; i++) oldIds.Add(Seed(db, peer, status: "delivered", createdAt: old, completedAt: old.AddMinutes(i)));
            for (var i = 0; i < 2; i++) oldIds.Add(Seed(db, peer, status: "dead_letter", createdAt: old, completedAt: old.AddMinutes(i)));
            oldIds.Add(Seed(db, peer, status: "delivered", createdAt: old, completedAt: null)); // legacy pre-migration row
            keepIds.Add(Seed(db, peer, status: "delivered", createdAt: old, completedAt: DateTimeOffset.UtcNow.AddHours(-1)));
            keepIds.Add(Seed(db, peer, status: "pending", createdAt: old, nextAttemptAt: DateTimeOffset.UtcNow.AddDays(1)));
            keepIds.Add(Seed(db, peer, status: "processing", createdAt: old, lockedUntil: DateTimeOffset.UtcNow.AddMinutes(5)));
            await db.SaveChangesAsync();
        }

        var worker = CreateWorker(new RecordingHttpClient((_, _) => Task.FromResult(Ok())), new FederationOptions
        {
            Enabled = true,
            OutboxRetentionDays = 7,
            OutboxPurgeBatchSize = 2,
        });
        var deleted = await worker.PurgeCompletedAsync();

        Assert.True(deleted >= oldIds.Count);
        await using var verify = _factory.Services.CreateAsyncScope();
        var vdb = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(0, await vdb.FederatedOutbox.CountAsync(o => oldIds.Contains(o.Id)));
        Assert.Equal(keepIds.Count, await vdb.FederatedOutbox.CountAsync(o => keepIds.Contains(o.Id)));
        Assert.Equal(0, await worker.PurgeCompletedAsync());
    }

    [Fact]
    public async Task OutboxSchema_HasLeaseAndCompletionIndexes_AndNoPendingMigrations()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var indexes = await db.Database
            .SqlQueryRaw<string>("SELECT indexname AS \"Value\" FROM pg_indexes WHERE tablename = 'federated_outbox'")
            .ToListAsync();
        Assert.Contains("IX_federated_outbox_Status_CompletedAt", indexes);
        Assert.Contains("IX_federated_outbox_Status_LockedUntil", indexes);
        Assert.Empty(await db.Database.GetPendingMigrationsAsync());
    }

    [Fact]
    public void FederationOptions_OutboxSettings_ClampToSafeValues()
    {
        var o = new FederationOptions
        {
            OutboxBatchSize = 0,
            OutboxMaxPerPeerPerBatch = -3,
            OutboxMaxConcurrentPeers = 1000,
            OutboxLeaseSeconds = 1,
            OutboxRetentionDays = 0,
            OutboxPurgeBatchSize = 0,
            OutboxPurgeIntervalMinutes = -1,
        };
        Assert.Equal(1, o.EffectiveOutboxBatchSize);
        Assert.Equal(1, o.EffectiveOutboxMaxPerPeerPerBatch);
        Assert.Equal(64, o.EffectiveOutboxMaxConcurrentPeers);
        Assert.Equal(5, o.EffectiveOutboxLeaseSeconds);
        Assert.Equal(1, o.EffectiveOutboxRetentionDays);
        Assert.Equal(1000, o.EffectiveOutboxPurgeBatchSize);
        Assert.Equal(1, o.EffectiveOutboxPurgeIntervalMinutes);
        var d = new FederationOptions();
        Assert.Equal((50, 10, 8, 120, 7, 1000, 60), (d.EffectiveOutboxBatchSize, d.EffectiveOutboxMaxPerPeerPerBatch,
            d.EffectiveOutboxMaxConcurrentPeers, d.EffectiveOutboxLeaseSeconds, d.EffectiveOutboxRetentionDays,
            d.EffectiveOutboxPurgeBatchSize, d.EffectiveOutboxPurgeIntervalMinutes));
    }

    // ---- helpers ----

    private static string UniqueDomain(string label) => $"{label}-{Guid.NewGuid():N}.outbox-test.example";

    private static S2SHttpResult Ok() => new(true, 200, "{}");

    /// <summary>Pushes any due rows seeded by other suites into the future so they cannot take this test's batch slots.</summary>
    private async Task ParkForeignDueRowsAsync()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var future = DateTimeOffset.UtcNow.AddYears(1);
        await db.FederatedOutbox
            .Where(o => o.Status == "pending" || o.Status == "processing")
            .ExecuteUpdateAsync(s => s
                .SetProperty(o => o.Status, "pending")
                .SetProperty(o => o.LockedUntil, (DateTimeOffset?)null)
                .SetProperty(o => o.NextAttemptAt, future));
    }

    private static Guid Seed(
        AppDbContext db,
        string domain,
        string status = "pending",
        DateTimeOffset? nextAttemptAt = null,
        DateTimeOffset? lockedUntil = null,
        DateTimeOffset? createdAt = null,
        DateTimeOffset? completedAt = null,
        DateTimeOffset? expiresAt = null)
    {
        var id = Guid.NewGuid();
        var created = createdAt ?? DateTimeOffset.UtcNow.AddMinutes(-5);
        db.FederatedOutbox.Add(new FederatedOutboxItem
        {
            Id = id,
            IdempotencyKey = $"perf03-{id:N}",
            TargetServerDomain = domain,
            EndpointPath = "/v1/s2s/messages",
            PayloadJson = $"{{\"id\":\"{id}\"}}",
            Status = status,
            NextAttemptAt = nextAttemptAt ?? DateTimeOffset.UtcNow.AddSeconds(-1),
            LockedUntil = lockedUntil,
            CreatedAt = created,
            CompletedAt = completedAt,
            ExpiresAt = expiresAt ?? DateTimeOffset.UtcNow.AddHours(72),
        });
        return id;
    }

    private FederatedOutboxWorker CreateWorker(IFederationHttpClient http, FederationOptions opts) =>
        new(new StubScopeFactory(_factory.Services.GetRequiredService<IServiceScopeFactory>(), http),
            new StaticOptionsMonitor(opts),
            NullLogger<FederatedOutboxWorker>.Instance);

    private sealed class StaticOptionsMonitor(FederationOptions value) : IOptionsMonitor<FederationOptions>
    {
        public FederationOptions CurrentValue => value;
        public FederationOptions Get(string? name) => value;
        public IDisposable? OnChange(Action<FederationOptions, string?> listener) => null;
    }

    /// <summary>Real scopes (real AppDbContext per scope) with the federation HTTP client swapped for a recorder.</summary>
    private sealed class StubScopeFactory(IServiceScopeFactory inner, IFederationHttpClient http) : IServiceScopeFactory
    {
        public IServiceScope CreateScope() => new Scope(inner.CreateScope(), http);

        private sealed class Scope(IServiceScope inner, IFederationHttpClient http) : IServiceScope, IServiceProvider
        {
            public IServiceProvider ServiceProvider => this;
            public object? GetService(Type serviceType) =>
                serviceType == typeof(IFederationHttpClient) ? http : inner.ServiceProvider.GetService(serviceType);
            public void Dispose() => inner.Dispose();
        }
    }

    private sealed class RecordingHttpClient(Func<string, Guid, Task<S2SHttpResult>> handler) : IFederationHttpClient
    {
        public ConcurrentQueue<(string Peer, Guid Id)> Calls { get; } = new();

        public Task<S2SHttpResult> SendSignedAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default)
        {
            var id = Guid.ParseExact(idempotencyKey!["perf03-".Length..], "N");
            Calls.Enqueue((targetPeerDomain, id));
            return handler(targetPeerDomain, id);
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();

        public Task<S2SStreamResult> SendSignedStreamAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();
    }
}
