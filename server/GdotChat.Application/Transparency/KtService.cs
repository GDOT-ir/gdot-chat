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
/// </summary>
public class KtService : IKtService
{
    /// <summary>pg_advisory_xact_lock key that serialises appends (dense LeafIndex, one head per size).</summary>
    public const long AppendLockKey = 0x6764_6F74_6B74; // "gdotkt"

    private readonly DbContext _db;
    private readonly IKtSigner _signer;
    private readonly KtForkHook _fork;
    private readonly KtOptions _ktOptions;
    private readonly ServerInfoOptions _serverOptions;
    private readonly Func<long> _nowMs;

    public KtService(
        DbContext db,
        IKtSigner signer,
        KtForkHook fork,
        IOptions<KtOptions>? ktOptions = null,
        IOptions<ServerInfoOptions>? serverOptions = null)
        : this(db, signer, fork, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), ktOptions?.Value, serverOptions?.Value) { }

    public KtService(
        DbContext db,
        IKtSigner signer,
        KtForkHook fork,
        Func<long> nowMs,
        KtOptions? ktOptions = null,
        ServerInfoOptions? serverOptions = null)
    {
        _db = db;
        _signer = signer;
        _fork = fork;
        _nowMs = nowMs;
        _ktOptions = ktOptions ?? new KtOptions();
        _serverOptions = serverOptions ?? new ServerInfoOptions();
    }

    public async Task AppendAsync(Guid userId, long version, byte[] listHash, long issuedAtMs, CancellationToken ct = default)
    {
        if (_db.Database.CurrentTransaction is null)
            throw new InvalidOperationException("KT append must run inside the device-list transaction.");

        await _db.Database.ExecuteSqlRawAsync($"SELECT pg_advisory_xact_lock({AppendLockKey})", ct);

        var hashes = await LoadLeafHashesAsync(ct);
        var leafHash = KtMessages.LeafHash(userId, version, listHash, issuedAtMs);
        var now = DateTimeOffset.UtcNow;
        _db.Set<KtLeaf>().Add(new KtLeaf
        {
            LeafIndex = hashes.Count,
            UserId = userId,
            ListVersion = version,
            ListHash = listHash,
            IssuedAtMs = issuedAtMs,
            LeafHash = leafHash,
            CreatedAt = now,
        });
        hashes.Add(leafHash);

        var lastIssued = await _db.Set<KtTreeHead>().AsNoTracking()
            .OrderByDescending(h => h.TreeSize).Select(h => (long?)h.IssuedAtMs).FirstOrDefaultAsync(ct) ?? 0;
        var head = Sign(hashes.Count, MerkleTree.Root(hashes), Math.Max(_nowMs(), lastIssued));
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
            var view = await ViewAsync(viewer, ct);
            return Sign(view.Count, MerkleTree.Root(view), _nowMs());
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
        var view = await ViewAsync(viewer, ct);
        var size = treeSize ?? view.Count;
        if (size <= leaf.LeafIndex || size > view.Count)
            throw new InvalidDeviceListException("KT_BAD_TREE_SIZE", "treeSize must cover the leaf and not exceed the log");
        var proof = MerkleTree.InclusionProof(view, (int)leaf.LeafIndex, (int)size);
        var head = await HeadForSizeAsync(viewer, view, size, ct);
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
        var view = await ViewAsync(viewer, ct);
        if (from < 0 || from > to || to > view.Count)
            throw new InvalidDeviceListException("KT_BAD_TREE_SIZE", "need 0 <= from <= to <= tree size");
        var proof = MerkleTree.ConsistencyProof(view, (int)from, (int)to);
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

    private async Task<IReadOnlyList<KtWitnessCosignatureDto>> LoadCosignaturesForHeadAsync(KtTreeHeadDto head, CancellationToken ct)
    {
        var configuredIds = _ktOptions.Witnesses
            .Where(w => !string.IsNullOrWhiteSpace(w.Id))
            .Select(w => w.Id.Trim())
            .ToHashSet(StringComparer.Ordinal);
        if (configuredIds.Count == 0) return [];

        var headRoot = Convert.FromBase64String(head.RootHashBase64);
        var rows = await _db.Set<KtWitnessCosignature>().AsNoTracking()
            .Where(c => c.TreeSize == head.TreeSize && c.SthIssuedAtMs == head.IssuedAt)
            .OrderBy(c => c.WitnessId)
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

    private async Task<KtTreeHeadDto> HeadForSizeAsync(Guid viewer, List<byte[]> view, long size, CancellationToken ct)
    {
        if (!_fork.IsForked(viewer))
        {
            var stored = await _db.Set<KtTreeHead>().AsNoTracking().FirstOrDefaultAsync(h => h.TreeSize == size, ct);
            if (stored is not null) return ToDto(stored);
        }
        return Sign(size, MerkleTree.Root(view.Take((int)size).ToList()), _nowMs());
    }

    private async Task<List<byte[]>> LoadLeafHashesAsync(CancellationToken ct)
    {
        var rows = await _db.Set<KtLeaf>().AsNoTracking()
            .OrderBy(l => l.LeafIndex)
            .Select(l => new { l.LeafIndex, l.LeafHash })
            .ToListAsync(ct);
        for (var i = 0; i < rows.Count; i++)
        {
            if (rows[i].LeafIndex != i)
                throw new InvalidOperationException($"KT log is not dense at index {i}.");
        }
        return rows.Select(r => r.LeafHash).ToList();
    }

    private async Task<List<byte[]>> ViewAsync(Guid viewer, CancellationToken ct)
    {
        var hashes = await LoadLeafHashesAsync(ct);
        if (_fork.IsForked(viewer)) hashes.Add(KtMessages.PhantomLeafHash(viewer));
        return hashes;
    }

    private KtTreeHeadDto Sign(long size, byte[] root, long issuedAt)
    {
        var sig = _signer.Sign(KtMessages.SthMessage(size, root, issuedAt));
        return new KtTreeHeadDto(size, Convert.ToBase64String(root), issuedAt, Convert.ToBase64String(sig));
    }

    private static KtTreeHeadDto ToDto(KtTreeHead h) =>
        new(h.TreeSize, Convert.ToBase64String(h.RootHash), h.IssuedAtMs, Convert.ToBase64String(h.Signature));
}
