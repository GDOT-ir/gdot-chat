using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Transparency;

/// <summary>
/// Minimal key-transparency log (Phase 1 step 5 + Round 6 Part 6b witnesses). One leaf per
/// accepted device-list version, appended in the same transaction as the list row; a signed tree
/// head is stored after every append, and verified witness cosignatures are bundled on checkpoints.
/// PERF-11: complete internal Merkle subtrees are persisted in kt_tree_nodes, so appends, roots and
/// proofs touch O(log N) rows instead of loading every leaf. Complete internal nodes read outside a
/// transaction are cached in a bounded LRU (<see cref="IKtNodeCache"/>).
/// </summary>
public class KtService : IKtService
{
    /// <summary>pg_advisory_xact_lock key that serialises appends (dense LeafIndex, one head per size).</summary>
    public const long AppendLockKey = 0x6764_6F74_6B74; // "gdotkt"

    /// <summary>
    /// Databases (by connection string) whose kt_tree_nodes table is known complete in this process,
    /// so reads skip the backfill completeness check. Only set after a committed check.
    /// </summary>
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> NodesVerified = new();

    private string DatabaseKey => _db.Database.GetConnectionString() ?? "";

    private readonly DbContext _db;
    private readonly IKtSigner _signer;
    private readonly KtForkHook _fork;
    private readonly KtOptions _ktOptions;
    private readonly ServerInfoOptions _serverOptions;
    private readonly Func<long> _nowMs;
    private readonly IKtNodeCache? _cache;

    public KtService(
        DbContext db,
        IKtSigner signer,
        KtForkHook fork,
        IOptions<KtOptions>? ktOptions = null,
        IOptions<ServerInfoOptions>? serverOptions = null,
        IKtNodeCache? nodeCache = null)
        : this(db, signer, fork, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), ktOptions?.Value, serverOptions?.Value, nodeCache) { }

    public KtService(
        DbContext db,
        IKtSigner signer,
        KtForkHook fork,
        Func<long> nowMs,
        KtOptions? ktOptions = null,
        ServerInfoOptions? serverOptions = null,
        IKtNodeCache? nodeCache = null)
    {
        _db = db;
        _signer = signer;
        _fork = fork;
        _nowMs = nowMs;
        _ktOptions = ktOptions ?? new KtOptions();
        _serverOptions = serverOptions ?? new ServerInfoOptions();
        _cache = nodeCache;
    }

    public async Task AppendAsync(Guid userId, long version, byte[] listHash, long issuedAtMs, CancellationToken ct = default)
    {
        if (_db.Database.CurrentTransaction is null)
            throw new InvalidOperationException("KT append must run inside the device-list transaction.");

        await _db.Database.ExecuteSqlRawAsync($"SELECT pg_advisory_xact_lock({AppendLockKey})", ct);

        var newIndex = await TreeSizeAsync(ct);
        await EnsureNodesAsync(newIndex, ct);

        var leafHash = KtMessages.LeafHash(userId, version, listHash, issuedAtMs);
        var now = DateTimeOffset.UtcNow;
        _db.Set<KtLeaf>().Add(new KtLeaf
        {
            LeafIndex = newIndex,
            UserId = userId,
            ListVersion = version,
            ListHash = listHash,
            IssuedAtMs = issuedAtMs,
            LeafHash = leafHash,
            CreatedAt = now,
        });

        // Walk up: while the new node is a right child, its left sibling completes a parent subtree.
        var current = leafHash;
        var idx = newIndex;
        var level = 0;
        while ((idx & 1) == 1)
        {
            var left = await LoadNodeAsync(level, idx - 1, ct);
            current = MerkleTree.NodeHash(left, current);
            _db.Set<KtTreeNode>().Add(new KtTreeNode { Level = level + 1, NodeIndex = idx >> 1, Hash = current });
            idx >>= 1;
            level++;
        }
        await _db.SaveChangesAsync(ct);

        var newSize = newIndex + 1;
        var root = await RootOfStoredTreeAsync(newSize, ct);

        var lastIssued = await _db.Set<KtTreeHead>().AsNoTracking()
            .OrderByDescending(h => h.TreeSize).Select(h => (long?)h.IssuedAtMs).FirstOrDefaultAsync(ct) ?? 0;
        var head = Sign(newSize, root, Math.Max(_nowMs(), lastIssued));
        _db.Set<KtTreeHead>().Add(new KtTreeHead
        {
            TreeSize = head.TreeSize,
            RootHash = Convert.FromBase64String(head.RootHashBase64),
            IssuedAtMs = head.IssuedAt,
            Signature = Convert.FromBase64String(head.SignatureBase64),
        });
        await _db.SaveChangesAsync(ct);
    }

    public async Task<KtTreeHeadDto> GetHeadAsync(Guid viewer, CancellationToken ct = default)
    {
        if (_fork.IsForked(viewer))
        {
            var real = await TreeSizeAsync(ct);
            var root = await ForkedRootAsync(viewer, real, real + 1, ct);
            return Sign(real + 1, root, _nowMs());
        }

        var stored = await _db.Set<KtTreeHead>().AsNoTracking().OrderByDescending(h => h.TreeSize).FirstOrDefaultAsync(ct);
        // Empty log: sign the empty head on the fly (nothing is stored before the first leaf).
        return stored is null ? Sign(0, MerkleTree.EmptyRoot(), _nowMs()) : ToDto(stored);
    }

    public Task<KtTreeHeadDto> GetPublicHeadAsync(CancellationToken ct = default) =>
        GetHeadAsync(Guid.Empty, ct);

    public Task<KtConsistencyDto> GetPublicConsistencyAsync(long from, long to, CancellationToken ct = default) =>
        GetConsistencyAsync(Guid.Empty, from, to, ct);

    public async Task<KtCheckpointDto> GetCheckpointAsync(Guid viewer, CancellationToken ct = default)
    {
        var head = await GetHeadAsync(viewer, ct);
        var cosigs = await LoadCosignaturesForHeadAsync(head, ct);
        return new KtCheckpointDto(head, cosigs);
    }

    public async Task<KtInclusionDto> GetInclusionAsync(Guid viewer, Guid userId, long version, long? treeSize, CancellationToken ct = default)
    {
        var leaf = await _db.Set<KtLeaf>().AsNoTracking()
            .FirstOrDefaultAsync(l => l.UserId == userId && l.ListVersion == version, ct)
            ?? throw new KtNotFoundException("No log entry for that list version.");
        var forked = _fork.IsForked(viewer);
        var real = await TreeSizeAsync(ct);
        var viewSize = forked ? real + 1 : real;
        var size = treeSize ?? viewSize;
        if (size <= leaf.LeafIndex || size > viewSize)
            throw new InvalidDeviceListException("KT_BAD_TREE_SIZE", "treeSize must cover the leaf and not exceed the log");

        var ranges = KtMerkleNodes.InclusionRanges(leaf.LeafIndex, size);
        var (nodes, extra) = await LoadRangesAsync(viewer, forked, real, ranges, ct);
        var proof = KtMerkleNodes.ResolveRanges(ranges, real, extra, nodes);
        var head = await HeadForSizeAsync(viewer, forked, real, size, ct);
        var cosigs = await LoadCosignaturesForHeadAsync(head, ct);
        return new KtInclusionDto(
            leaf.LeafIndex,
            size,
            leaf.IssuedAtMs,
            Convert.ToBase64String(leaf.ListHash),
            proof.Select(Convert.ToBase64String).ToList(),
            head,
            cosigs);
    }

    public async Task<KtConsistencyDto> GetConsistencyAsync(Guid viewer, long from, long to, CancellationToken ct = default)
    {
        var forked = _fork.IsForked(viewer);
        var real = await TreeSizeAsync(ct);
        var viewSize = forked ? real + 1 : real;
        if (from < 0 || from > to || to > viewSize)
            throw new InvalidDeviceListException("KT_BAD_TREE_SIZE", "need 0 <= from <= to <= tree size");
        var ranges = KtMerkleNodes.ConsistencyRanges(from, to);
        var (nodes, extra) = await LoadRangesAsync(viewer, forked, real, ranges, ct);
        var proof = KtMerkleNodes.ResolveRanges(ranges, real, extra, nodes);
        return new KtConsistencyDto(from, to, proof.Select(Convert.ToBase64String).ToList());
    }

    public async Task<KtWitnessCosignatureDto> SubmitCosignatureAsync(SubmitKtCosignatureRequest request, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(request.WitnessId))
            throw new InvalidDeviceListException("KT_WITNESS_UNKNOWN", "WitnessId is required.");

        var witness = _ktOptions.Witnesses.FirstOrDefault(w =>
            string.Equals(w.Id, request.WitnessId.Trim(), StringComparison.Ordinal));
        if (witness is null || string.IsNullOrWhiteSpace(witness.PublicKey))
            throw new InvalidDeviceListException("KT_WITNESS_UNKNOWN", "Witness is not configured on this server.");

        byte[] witnessPub;
        byte[] root;
        byte[] sig;
        try
        {
            witnessPub = Convert.FromBase64String(witness.PublicKey.Trim());
            root = Convert.FromBase64String(request.RootHashBase64);
            sig = Convert.FromBase64String(request.SignatureBase64);
        }
        catch (FormatException)
        {
            throw new InvalidDeviceListException("KT_WITNESS_BAD_FORMAT", "Invalid base64 encoding in witness cosignature.");
        }

        if (witnessPub.Length != 32 || root.Length != 32 || sig.Length != 64)
            throw new InvalidDeviceListException("KT_WITNESS_BAD_FORMAT", "Invalid key, root, or signature length.");

        // Ensure the cosigned head actually exists in this server's real (unforked) log.
        if (request.TreeSize > 0)
        {
            var stored = await _db.Set<KtTreeHead>().AsNoTracking()
                .FirstOrDefaultAsync(h => h.TreeSize == request.TreeSize, ct)
                ?? throw new KtNotFoundException($"No stored tree head for size {request.TreeSize}.");
            if (!stored.RootHash.AsSpan().SequenceEqual(root) || stored.IssuedAtMs != request.SthIssuedAt)
                throw new InvalidDeviceListException("KT_WITNESS_HEAD_MISMATCH", "Cosignature does not match the stored tree head.");
        }
        else if (request.TreeSize == 0)
        {
            if (!MerkleTree.EmptyRoot().AsSpan().SequenceEqual(root))
                throw new InvalidDeviceListException("KT_WITNESS_HEAD_MISMATCH", "Empty tree head root mismatch.");
        }
        else
        {
            throw new InvalidDeviceListException("KT_BAD_TREE_SIZE", "TreeSize must be non-negative.");
        }

        var serverId = KtMessages.ResolveServerIdGuid(_serverOptions.ServerId, _signer.PublicKey);
        if (!KtMessages.VerifyWitnessCosignature(witnessPub, serverId, request.TreeSize, root, request.SthIssuedAt, request.CosignedAt, sig))
            throw new InvalidDeviceListException("KT_WITNESS_BAD_SIGNATURE", "Witness Ed25519 cosignature verification failed.");

        var witnessId = witness.Id.Trim();
        var existing = await _db.Set<KtWitnessCosignature>()
            .FirstOrDefaultAsync(c => c.TreeSize == request.TreeSize && c.WitnessId == witnessId, ct);
        if (existing is null)
        {
            _db.Set<KtWitnessCosignature>().Add(new KtWitnessCosignature
            {
                TreeSize = request.TreeSize,
                WitnessId = witnessId,
                RootHash = root,
                SthIssuedAtMs = request.SthIssuedAt,
                CosignedAtMs = request.CosignedAt,
                Signature = sig,
            });
        }
        else if (request.CosignedAt >= existing.CosignedAtMs)
        {
            existing.RootHash = root;
            existing.SthIssuedAtMs = request.SthIssuedAt;
            existing.CosignedAtMs = request.CosignedAt;
            existing.Signature = sig;
        }
        await _db.SaveChangesAsync(ct);

        return new KtWitnessCosignatureDto(witnessId, request.CosignedAt, Convert.ToBase64String(sig));
    }

    // ---------- PERF-11 incremental tree ----------

    /// <summary>Current number of stored leaves (dense LeafIndex 0..size-1), via the primary key.</summary>
    private async Task<long> TreeSizeAsync(CancellationToken ct)
    {
        var max = await _db.Set<KtLeaf>().AsNoTracking()
            .OrderByDescending(l => l.LeafIndex)
            .Select(l => (long?)l.LeafIndex)
            .FirstOrDefaultAsync(ct);
        if (max is null) return 0;
        var size = max.Value + 1;
        if (await _db.Set<KtLeaf>().LongCountAsync(ct) != size)
            throw new InvalidOperationException("KT log is not dense.");
        return size;
    }

    /// <summary>
    /// Idempotent backfill for logs written before kt_tree_nodes existed: if any complete internal
    /// node is missing, rebuild every complete node from the stored leaves (insert-if-absent).
    /// </summary>
    private async Task EnsureNodesAsync(long size, CancellationToken ct)
    {
        if (size < 2) return;
        var committed = _db.Database.CurrentTransaction is null;
        if (committed && NodesVerified.ContainsKey(DatabaseKey)) return;
        long expected = 0;
        for (var s = size; s > 1;) { s >>= 1; expected += s; }
        if (await _db.Set<KtTreeNode>().LongCountAsync(ct) >= expected)
        {
            if (committed) NodesVerified[DatabaseKey] = 0;
            return;
        }
        await BackfillNodesAsync(size, ct);
        if (committed) NodesVerified[DatabaseKey] = 0;
    }

    /// <summary>Populates every missing complete internal node for the first <paramref name="size"/> leaves.</summary>
    public async Task BackfillNodesAsync(long size, CancellationToken ct = default)
    {
        var leaves = await _db.Set<KtLeaf>().AsNoTracking()
            .Where(l => l.LeafIndex < size)
            .OrderBy(l => l.LeafIndex)
            .Select(l => new { l.LeafIndex, l.LeafHash })
            .ToListAsync(ct);
        if (leaves.Count != size || leaves.Where((l, i) => l.LeafIndex != i).Any())
            throw new InvalidOperationException("KT log is not dense.");

        var existing = (await _db.Set<KtTreeNode>().AsNoTracking()
                .Select(n => new { n.Level, n.NodeIndex }).ToListAsync(ct))
            .Select(n => new KtNodeCoord(n.Level, n.NodeIndex)).ToHashSet();

        IReadOnlyList<byte[]> levelHashes = leaves.Select(l => l.LeafHash).ToList();
        var missing = new List<KtTreeNode>();
        for (var level = 1; levelHashes.Count >= 2; level++)
        {
            var parents = new List<byte[]>(levelHashes.Count / 2);
            for (var i = 0; i + 1 < levelHashes.Count; i += 2)
            {
                var h = MerkleTree.NodeHash(levelHashes[i], levelHashes[i + 1]);
                parents.Add(h);
                if (!existing.Contains(new KtNodeCoord(level, i / 2)))
                    missing.Add(new KtTreeNode { Level = level, NodeIndex = i / 2, Hash = h });
            }
            levelHashes = parents;
        }
        if (missing.Count == 0) return;

        foreach (var n in missing)
        {
            await _db.Database.ExecuteSqlAsync(
                $"INSERT INTO kt_tree_nodes (\"Level\", \"NodeIndex\", \"Hash\") VALUES ({n.Level}, {n.NodeIndex}, {n.Hash}) ON CONFLICT DO NOTHING", ct);
        }
    }

    /// <summary>Reads one stored node (used by append, inside its transaction; never cached).</summary>
    private async Task<byte[]> LoadNodeAsync(int level, long index, CancellationToken ct)
    {
        if (level == 0)
        {
            return await _db.Set<KtLeaf>().AsNoTracking().Where(l => l.LeafIndex == index).Select(l => l.LeafHash).FirstOrDefaultAsync(ct)
                ?? throw new InvalidOperationException($"KT log is missing leaf {index}.");
        }
        return await _db.Set<KtTreeNode>().AsNoTracking().Where(n => n.Level == level && n.NodeIndex == index).Select(n => n.Hash).FirstOrDefaultAsync(ct)
            ?? throw new InvalidOperationException($"KT tree node (level {level}, index {index}) is missing.");
    }

    /// <summary>Root of the first <paramref name="size"/> stored leaves from the frontier (at most log2(size)+1 nodes).</summary>
    private async Task<byte[]> RootOfStoredTreeAsync(long size, CancellationToken ct)
    {
        if (size == 0) return MerkleTree.EmptyRoot();
        var frontier = KtMerkleNodes.Frontier(size);
        var nodes = await LoadCoordsAsync(frontier, allowCacheWrite: false, ct);
        return KtMerkleNodes.FoldFrontier(frontier.Select(c => nodes[c]).ToList());
    }

    private async Task<byte[]> ForkedRootAsync(Guid viewer, long real, long size, CancellationToken ct)
    {
        var needed = new HashSet<KtNodeCoord>();
        KtMerkleNodes.CollectRange(0, size, real, needed);
        var nodes = await LoadCoordsAsync(needed, allowCacheWrite: false, ct);
        return KtMerkleNodes.Root(size, real, KtMessages.PhantomLeafHash(viewer), nodes);
    }

    /// <summary>
    /// Loads every stored node needed for the given ranges: cache first (internal nodes), then at most
    /// one query for missing leaves and one for missing internal nodes. Committed, unforked reads may
    /// populate the cache.
    /// </summary>
    private async Task<(Dictionary<KtNodeCoord, byte[]> Nodes, byte[]? Extra)> LoadRangesAsync(
        Guid viewer, bool forked, long real, List<(long Start, long End)> ranges, CancellationToken ct)
    {
        await EnsureNodesAsync(real, ct);
        var needed = new HashSet<KtNodeCoord>();
        foreach (var (s, e) in ranges) KtMerkleNodes.CollectRange(s, e, real, needed);
        var cacheable = !forked && _db.Database.CurrentTransaction is null;
        var nodes = await LoadCoordsAsync(needed, cacheable, ct);
        return (nodes, forked ? KtMessages.PhantomLeafHash(viewer) : null);
    }

    private async Task<Dictionary<KtNodeCoord, byte[]>> LoadCoordsAsync(IEnumerable<KtNodeCoord> coords, bool allowCacheWrite, CancellationToken ct)
    {
        var result = new Dictionary<KtNodeCoord, byte[]>();
        var missingLeaves = new List<long>();
        var missingNodes = new List<KtNodeCoord>();
        var useCache = _cache is not null;
        foreach (var c in coords.Distinct())
        {
            if (c.Level == 0) { missingLeaves.Add(c.NodeIndex); continue; }
            if (useCache && _cache!.TryGet(c.Level, c.NodeIndex, out var cached)) { result[c] = cached; continue; }
            missingNodes.Add(c);
        }

        if (missingLeaves.Count > 0)
        {
            var rows = await _db.Set<KtLeaf>().AsNoTracking()
                .Where(l => missingLeaves.Contains(l.LeafIndex))
                .Select(l => new { l.LeafIndex, l.LeafHash })
                .ToListAsync(ct);
            foreach (var r in rows) result[new KtNodeCoord(0, r.LeafIndex)] = r.LeafHash;
            if (rows.Count != missingLeaves.Count)
                throw new InvalidOperationException("KT log is missing a leaf needed for a proof.");
        }

        if (missingNodes.Count > 0)
        {
            var levels = missingNodes.Select(c => c.Level).Distinct().ToList();
            var indexes = missingNodes.Select(c => c.NodeIndex).Distinct().ToList();
            var wanted = missingNodes.ToHashSet();
            var rows = await _db.Set<KtTreeNode>().AsNoTracking()
                .Where(n => levels.Contains(n.Level) && indexes.Contains(n.NodeIndex))
                .Select(n => new { n.Level, n.NodeIndex, n.Hash })
                .ToListAsync(ct);
            var found = 0;
            foreach (var r in rows)
            {
                var c = new KtNodeCoord(r.Level, r.NodeIndex);
                if (!wanted.Contains(c)) continue;
                result[c] = r.Hash;
                found++;
                // Only committed reads (no open transaction) and real, unforked views fill the cache.
                if (useCache && allowCacheWrite) _cache!.Set(c.Level, c.NodeIndex, r.Hash);
            }
            if (found != missingNodes.Count)
                throw new InvalidOperationException("KT tree node needed for a proof is missing.");
        }
        return result;
    }

    private async Task<IReadOnlyList<KtWitnessCosignatureDto>> LoadCosignaturesForHeadAsync(KtTreeHeadDto head, CancellationToken ct)
    {
        var configuredIds = _ktOptions.Witnesses
            .Where(w => !string.IsNullOrWhiteSpace(w.Id))
            .Select(w => w.Id.Trim())
            .ToHashSet(StringComparer.Ordinal);
        if (configuredIds.Count == 0) return [];

        var headRoot = Convert.FromBase64String(head.RootHashBase64);
        var rows = await _db.Set<KtWitnessCosignature>().AsNoTracking()
            .Where(c => c.TreeSize == head.TreeSize && c.SthIssuedAtMs == head.IssuedAt && configuredIds.Contains(c.WitnessId))
            .OrderBy(c => c.WitnessId)
            .Take(configuredIds.Count)
            .ToListAsync(ct);

        var result = new List<KtWitnessCosignatureDto>();
        foreach (var row in rows)
        {
            if (!configuredIds.Contains(row.WitnessId)) continue;
            if (!row.RootHash.AsSpan().SequenceEqual(headRoot)) continue;
            result.Add(new KtWitnessCosignatureDto(row.WitnessId, row.CosignedAtMs, Convert.ToBase64String(row.Signature)));
        }
        return result;
    }

    private async Task<KtTreeHeadDto> HeadForSizeAsync(Guid viewer, bool forked, long real, long size, CancellationToken ct)
    {
        if (!forked)
        {
            var stored = await _db.Set<KtTreeHead>().AsNoTracking().FirstOrDefaultAsync(h => h.TreeSize == size, ct);
            if (stored is not null) return ToDto(stored);
        }
        byte[] root;
        if (forked && size == real + 1)
            root = await ForkedRootAsync(viewer, real, size, ct);
        else
        {
            await EnsureNodesAsync(real, ct);
            root = await RootOfStoredTreeAsync(size, ct);
        }
        return Sign(size, root, _nowMs());
    }

    private KtTreeHeadDto Sign(long size, byte[] root, long issuedAt)
    {
        var sig = _signer.Sign(KtMessages.SthMessage(size, root, issuedAt));
        return new KtTreeHeadDto(size, Convert.ToBase64String(root), issuedAt, Convert.ToBase64String(sig));
    }

    private static KtTreeHeadDto ToDto(KtTreeHead h) =>
        new(h.TreeSize, Convert.ToBase64String(h.RootHash), h.IssuedAtMs, Convert.ToBase64String(h.Signature));
}
