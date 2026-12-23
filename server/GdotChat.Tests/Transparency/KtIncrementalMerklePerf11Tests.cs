using System.Data.Common;
using System.Diagnostics;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Npgsql;

namespace GdotChat.Tests.Transparency;

/// <summary>
/// PERF-11: the incremental (O(log N)) KT Merkle tree backed by kt_tree_nodes plus the bounded
/// committed-read-only node cache must be byte-for-byte identical to the reference
/// <see cref="MerkleTree"/> over the full leaf list. Each test owns a freshly created database on the
/// integration PostgreSQL server, so fixtures never depend on (or disturb) shared test data.
/// </summary>
[Collection("Integration")]
public sealed class KtIncrementalMerklePerf11Tests : IAsyncLifetime
{
    private static readonly long[] TrickySizes = [1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 100];

    private readonly GdotChatWebApplicationFactory _factory;
    private readonly string _dbName = "kt_perf11_" + Guid.NewGuid().ToString("N");
    private string _adminCs = "";
    private string _cs = "";
    private readonly Ed25519KtSigner _signer = new(Convert.FromBase64String(GdotChatWebApplicationFactory.TestKtSeedBase64));
    private readonly List<(Guid User, long Version)> _entries = [];

    public KtIncrementalMerklePerf11Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    public async Task InitializeAsync()
    {
        _adminCs = _factory.ConnectionString;
        var admin = new NpgsqlConnectionStringBuilder(_adminCs);
        await using (var conn = new NpgsqlConnection(admin.ConnectionString))
        {
            await conn.OpenAsync();
            await using var cmd = new NpgsqlCommand($"CREATE DATABASE \"{_dbName}\"", conn);
            await cmd.ExecuteNonQueryAsync();
        }
        admin.Database = _dbName;
        _cs = admin.ConnectionString;
        await using var db = NewDb();
        await db.Database.MigrateAsync();
    }

    public async Task DisposeAsync()
    {
        _signer.Dispose();
        NpgsqlConnection.ClearAllPools();
        var admin = new NpgsqlConnectionStringBuilder(_adminCs);
        await using var conn = new NpgsqlConnection(admin.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand($"DROP DATABASE IF EXISTS \"{_dbName}\" WITH (FORCE)", conn);
        await cmd.ExecuteNonQueryAsync();
    }

    private AppDbContext NewDb(DbCommandInterceptor? interceptor = null)
    {
        var b = new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(_cs);
        if (interceptor is not null) b.AddInterceptors(interceptor);
        return new AppDbContext(b.Options);
    }

    private KtService NewService(AppDbContext db, KtForkHook? fork = null, IKtNodeCache? cache = null) =>
        new(db, _signer, fork ?? new KtForkHook(), () => 1_700_000_000_000L, null, null, cache);

    /// <summary>Appends leaves 0..count-1 through the real AppendAsync path, each in its own transaction.</summary>
    private async Task AppendAsync(int count)
    {
        await using var db = NewDb();
        var svc = NewService(db);
        var start = _entries.Count;
        for (var i = start; i < count; i++)
        {
            var user = Guid.NewGuid();
            var listHash = new byte[32];
            Random.Shared.NextBytes(listHash);
            await using var tx = await db.Database.BeginTransactionAsync();
            await svc.AppendAsync(user, 1, listHash, 1_700_000_000_000L + i);
            await tx.CommitAsync();
            db.ChangeTracker.Clear();
            _entries.Add((user, 1));
        }
    }

    private static async Task<List<byte[]>> AllLeavesAsync(AppDbContext db) =>
        await db.KtLeaves.AsNoTracking().OrderBy(l => l.LeafIndex).Select(l => l.LeafHash).ToListAsync();

    private static List<byte[]> Decode(IEnumerable<string> b64) => b64.Select(Convert.FromBase64String).ToList();

    private static void AssertProofsEqual(List<byte[]> expected, List<byte[]> actual)
    {
        Assert.Equal(expected.Count, actual.Count);
        for (var i = 0; i < expected.Count; i++) Assert.Equal(expected[i], actual[i]);
    }

    [Fact]
    public async Task Append_StoresExactRoots_AndCompleteNodes_ForEveryTrickySize()
    {
        var targets = TrickySizes.ToHashSet();
        for (var n = 1; n <= TrickySizes.Max(); n++)
        {
            await AppendAsync(n);
            if (!targets.Contains(n)) continue;
            await using var db = NewDb();
            var leaves = await AllLeavesAsync(db);
            Assert.Equal(n, leaves.Count);
            var head = await db.KtTreeHeads.AsNoTracking().SingleAsync(h => h.TreeSize == n);
            Assert.Equal(MerkleTree.Root(leaves), head.RootHash);

            // Every complete aligned subtree is stored, and nothing else.
            long expectedNodes = 0;
            for (long s = n; s > 1;) { s >>= 1; expectedNodes += s; }
            var nodes = await db.KtTreeNodes.AsNoTracking().ToListAsync();
            Assert.Equal(expectedNodes, nodes.Count);
            foreach (var node in nodes)
            {
                var size = 1 << node.Level;
                var start = (int)(node.NodeIndex * size);
                Assert.Equal(MerkleTree.Root(leaves.GetRange(start, (int)size)), node.Hash);
            }

            var svc = NewService(db, cache: new BoundedKtNodeCache());
            var dto = await svc.GetHeadAsync(Guid.NewGuid());
            Assert.Equal(n, dto.TreeSize);
            Assert.Equal(Convert.ToBase64String(MerkleTree.Root(leaves)), dto.RootHashBase64);
        }
    }

    [Fact]
    public async Task InclusionAndConsistency_AreByteIdenticalToReference_ForEveryLeafAndPair()
    {
        await AppendAsync((int)TrickySizes.Max());
        await using var db = NewDb();
        var leaves = await AllLeavesAsync(db);
        var cache = new BoundedKtNodeCache();
        var svc = NewService(db, cache: cache);
        var viewer = Guid.NewGuid();

        foreach (var n in TrickySizes)
        {
            for (var i = 0; i < n; i++)
            {
                var (user, version) = _entries[i];
                var inc = await svc.GetInclusionAsync(viewer, user, version, n);
                Assert.Equal(i, inc.LeafIndex);
                AssertProofsEqual(MerkleTree.InclusionProof(leaves, i, (int)n), Decode(inc.AuditPathBase64));
                Assert.Equal(Convert.ToBase64String(MerkleTree.Root(leaves.Take((int)n).ToList())), inc.Head.RootHashBase64);
                Assert.True(MerkleTree.VerifyInclusion(i, n, leaves[i], Decode(inc.AuditPathBase64), Convert.FromBase64String(inc.Head.RootHashBase64)));
            }
            // Default treeSize = current log size.
            var latest = await svc.GetInclusionAsync(viewer, _entries[0].User, 1, null);
            Assert.Equal(leaves.Count, latest.TreeSize);

            for (var m = 0; m <= n; m++)
            {
                var cons = await svc.GetConsistencyAsync(viewer, m, n);
                AssertProofsEqual(MerkleTree.ConsistencyProof(leaves, (int)m, (int)n), Decode(cons.ProofBase64));
            }
        }
    }

    [Fact]
    public async Task Rollback_LeavesNoNodesOrCacheEntries_AndNextAppendIsCorrect()
    {
        await AppendAsync(5);
        var cache = new BoundedKtNodeCache();
        int nodesBefore;
        await using (var db = NewDb()) nodesBefore = await db.KtTreeNodes.CountAsync();

        await using (var db = NewDb())
        {
            var svc = NewService(db, cache: cache);
            await using var tx = await db.Database.BeginTransactionAsync();
            // 5 -> 6, 7, 8: appending the 8th leaf completes nodes (1,3), (2,1) and (3,0).
            for (var i = 0; i < 3; i++)
                await svc.AppendAsync(Guid.NewGuid(), 1, new byte[32], 1_700_000_000_100L + i);
            Assert.Equal(8, await db.KtLeaves.CountAsync());
            Assert.True(await db.KtTreeNodes.AnyAsync(n => n.Level == 3));
            // A read inside the open transaction must not populate the cache.
            await svc.GetConsistencyAsync(Guid.NewGuid(), 1, 8);
            Assert.Equal(0, cache.Count);
            await tx.RollbackAsync();
        }

        await using (var db = NewDb())
        {
            Assert.Equal(5, await db.KtLeaves.CountAsync());
            Assert.Equal(nodesBefore, await db.KtTreeNodes.CountAsync());
            Assert.False(await db.KtTreeNodes.AnyAsync(n => n.Level == 3));
            Assert.Equal(5, await db.KtTreeHeads.MaxAsync(h => h.TreeSize));
        }
        Assert.Equal(0, cache.Count);

        await AppendAsync(8);
        await using (var db = NewDb())
        {
            var leaves = await AllLeavesAsync(db);
            Assert.Equal(8, leaves.Count);
            for (var n = 6; n <= 8; n++)
            {
                var head = await db.KtTreeHeads.AsNoTracking().SingleAsync(h => h.TreeSize == n);
                Assert.Equal(MerkleTree.Root(leaves.Take(n).ToList()), head.RootHash);
            }
            var svc = NewService(db, cache: cache);
            var cons = await svc.GetConsistencyAsync(Guid.NewGuid(), 5, 8);
            AssertProofsEqual(MerkleTree.ConsistencyProof(leaves, 5, 8), Decode(cons.ProofBase64));
        }
    }

    [Fact]
    public async Task Cache_IsPopulatedByCommittedReads_ServesRepeats_AndRespectsCapacity()
    {
        await AppendAsync(64);
        var counter = new QueryCounter();
        var cache = new BoundedKtNodeCache();
        await using var db = NewDb(counter);
        var svc = NewService(db, cache: cache);
        var viewer = Guid.NewGuid();

        // Size 64 is a perfect tree: the root is the single node (6, 0) and proofs use internal nodes.
        counter.NodeQueries = 0;
        var first = await svc.GetConsistencyAsync(viewer, 32, 64);
        Assert.True(counter.NodeQueries >= 1);
        Assert.True(cache.Count > 0);
        var populated = cache.Count;

        counter.NodeQueries = 0;
        var hitsBefore = cache.Hits;
        var second = await svc.GetConsistencyAsync(viewer, 32, 64);
        Assert.Equal(0, counter.NodeQueries); // fully served from the cache
        Assert.True(cache.Hits > hitsBefore);
        Assert.Equal(first.ProofBase64, second.ProofBase64);

        var (user, version) = _entries[5];
        await svc.GetInclusionAsync(viewer, user, version, 64);
        counter.NodeQueries = 0;
        var inc = await svc.GetInclusionAsync(viewer, user, version, 64);
        Assert.Equal(0, counter.NodeQueries);
        var leaves = await AllLeavesAsync(db);
        AssertProofsEqual(MerkleTree.InclusionProof(leaves, 5, 64), Decode(inc.AuditPathBase64));
        Assert.True(cache.Count >= populated);

        // Appends never write to the cache.
        var before = cache.Count;
        await using (var tx = await db.Database.BeginTransactionAsync())
        {
            await svc.AppendAsync(Guid.NewGuid(), 1, new byte[32], 1_700_000_000_500L);
            await tx.CommitAsync();
        }
        Assert.Equal(before, cache.Count);

        // Bounded: LRU eviction keeps Count <= Capacity.
        var small = new BoundedKtNodeCache(3);
        for (var i = 0; i < 10; i++) small.Set(1, i, new byte[32]);
        Assert.Equal(3, small.Count);
        Assert.False(small.TryGet(1, 0, out _));
        Assert.True(small.TryGet(1, 9, out _));
        var disabled = new BoundedKtNodeCache(0);
        disabled.Set(1, 1, new byte[32]);
        Assert.Equal(0, disabled.Count);
        Assert.False(disabled.TryGet(1, 1, out _));
    }

    [Fact]
    public async Task Backfill_RestoresExactRootsAndProofs_ForLegacyLogsWithoutNodes()
    {
        // Simulate a log written before kt_tree_nodes existed: raw leaves only.
        const int n = 45;
        await using (var db = NewDb())
        {
            for (var i = 0; i < n; i++)
            {
                var user = Guid.NewGuid();
                var listHash = new byte[32];
                Random.Shared.NextBytes(listHash);
                var issued = 1_700_000_000_000L + i;
                db.KtLeaves.Add(new KtLeaf
                {
                    LeafIndex = i,
                    UserId = user,
                    ListVersion = 1,
                    ListHash = listHash,
                    IssuedAtMs = issued,
                    LeafHash = KtMessages.LeafHash(user, 1, listHash, issued),
                    CreatedAt = DateTimeOffset.UtcNow,
                });
                _entries.Add((user, 1));
            }
            await db.SaveChangesAsync();
            Assert.Equal(0, await db.KtTreeNodes.CountAsync());
        }

        await using (var db = NewDb())
        {
            var leaves = await AllLeavesAsync(db);
            var svc = NewService(db, cache: new BoundedKtNodeCache());
            var viewer = Guid.NewGuid();
            // Reads on an un-backfilled legacy log self-heal.
            for (var i = 0; i < n; i += 4)
            {
                var inc = await svc.GetInclusionAsync(viewer, _entries[i].User, 1, n);
                AssertProofsEqual(MerkleTree.InclusionProof(leaves, i, n), Decode(inc.AuditPathBase64));
            }
            Assert.True(await db.KtTreeNodes.AnyAsync());

            // Idempotent explicit backfill.
            await svc.BackfillNodesAsync(n);
            var count = await db.KtTreeNodes.CountAsync();
            await svc.BackfillNodesAsync(n);
            Assert.Equal(count, await db.KtTreeNodes.CountAsync());
        }

        // Appends continue correctly on top of the backfilled nodes.
        await AppendAsync(n + 20);
        await using (var db = NewDb())
        {
            var leaves = await AllLeavesAsync(db);
            var svc = NewService(db, cache: new BoundedKtNodeCache());
            for (var size = n + 1; size <= n + 20; size++)
            {
                var head = await db.KtTreeHeads.AsNoTracking().SingleAsync(h => h.TreeSize == size);
                Assert.Equal(MerkleTree.Root(leaves.Take(size).ToList()), head.RootHash);
            }
            for (var m = 0; m <= leaves.Count; m++)
            {
                var cons = await svc.GetConsistencyAsync(Guid.NewGuid(), m, leaves.Count);
                AssertProofsEqual(MerkleTree.ConsistencyProof(leaves, m, leaves.Count), Decode(cons.ProofBase64));
            }
        }
    }

    [Fact]
    public async Task ForkHook_ProducesExactForkedRootsAndProofs_WithoutPollutingCache()
    {
        await AppendAsync(11);
        var cache = new BoundedKtNodeCache();
        var fork = new KtForkHook();
        var viewer = Guid.NewGuid();
        fork.Fork([viewer]);
        await using var db = NewDb();
        var leaves = await AllLeavesAsync(db);
        var view = leaves.Append(KtMessages.PhantomLeafHash(viewer)).ToList();
        var svc = NewService(db, fork, cache);

        // Warm the cache with a real viewer first.
        var real = Guid.NewGuid();
        await svc.GetConsistencyAsync(real, 3, 11);
        var warm = cache.Count;
        Assert.True(warm > 0);

        var head = await svc.GetHeadAsync(viewer);
        Assert.Equal(12, head.TreeSize);
        Assert.Equal(Convert.ToBase64String(MerkleTree.Root(view)), head.RootHashBase64);
        var realHead = await svc.GetHeadAsync(real);
        Assert.Equal(11, realHead.TreeSize);
        Assert.NotEqual(realHead.RootHashBase64, head.RootHashBase64);

        for (var i = 0; i < 12; i++)
        {
            for (var size = i + 1; size <= 12; size++)
            {
                if (i >= 11) continue; // phantom leaf has no (user, version) row
                var inc = await svc.GetInclusionAsync(viewer, _entries[i].User, 1, size);
                AssertProofsEqual(MerkleTree.InclusionProof(view, i, size), Decode(inc.AuditPathBase64));
                Assert.Equal(Convert.ToBase64String(MerkleTree.Root(view.Take(size).ToList())), inc.Head.RootHashBase64);
            }
        }
        for (var to = 0; to <= 12; to++)
            for (var from = 0; from <= to; from++)
            {
                var cons = await svc.GetConsistencyAsync(viewer, from, to);
                AssertProofsEqual(MerkleTree.ConsistencyProof(view, from, to), Decode(cons.ProofBase64));
            }

        // Forked reads never add entries; the cache still only holds real committed nodes.
        Assert.Equal(warm, cache.Count);
        foreach (var node in await db.KtTreeNodes.AsNoTracking().ToListAsync())
        {
            if (cache.TryGet(node.Level, node.NodeIndex, out var h)) Assert.Equal(node.Hash, h);
        }
    }

    [Fact]
    public async Task Scale_500Leaves_ProofsMatchReferenceQuickly()
    {
        await AppendAsync(500);
        await using var db = NewDb();
        var leaves = await AllLeavesAsync(db);
        Assert.Equal(500, leaves.Count);
        var svc = NewService(db, cache: new BoundedKtNodeCache());
        var viewer = Guid.NewGuid();
        var sw = Stopwatch.StartNew();
        var rng = new Random(11);
        for (var t = 0; t < 200; t++)
        {
            var size = rng.Next(1, 501);
            var i = rng.Next(size);
            var inc = await svc.GetInclusionAsync(viewer, _entries[i].User, 1, size);
            AssertProofsEqual(MerkleTree.InclusionProof(leaves, i, size), Decode(inc.AuditPathBase64));
            var to = rng.Next(0, 501);
            var from = rng.Next(0, to + 1);
            var cons = await svc.GetConsistencyAsync(viewer, from, to);
            AssertProofsEqual(MerkleTree.ConsistencyProof(leaves, from, to), Decode(cons.ProofBase64));
        }
        sw.Stop();
        for (var n = 1; n <= 500; n++)
        {
            var head = await db.KtTreeHeads.AsNoTracking().SingleAsync(h => h.TreeSize == n);
            Assert.Equal(MerkleTree.Root(leaves.Take(n).ToList()), head.RootHash);
        }
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(60), $"proof checks took {sw.Elapsed}");
    }

    private sealed class QueryCounter : DbCommandInterceptor
    {
        public int NodeQueries;

        private void Count(DbCommand command)
        {
            if (command.CommandText.Contains("kt_tree_nodes", StringComparison.Ordinal))
                Interlocked.Increment(ref NodeQueries);
        }

        public override InterceptionResult<DbDataReader> ReaderExecuting(DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result)
        {
            Count(command);
            return result;
        }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            Count(command);
            return ValueTask.FromResult(result);
        }
    }
}
