using System.Collections.Concurrent;
using GdotChat.Application.DTOs;
using NSec.Cryptography;

namespace GdotChat.Application.Transparency;

/// <summary>Signs tree heads with the KT Ed25519 key (Kt:SigningKey).</summary>
public interface IKtSigner
{
    byte[] PublicKey { get; }
    byte[] Sign(byte[] message);
}

public sealed class Ed25519KtSigner : IKtSigner, IDisposable
{
    private readonly Key _key;

    public Ed25519KtSigner(byte[] seed)
    {
        if (seed.Length != 32) throw new ArgumentException("KT signing key must be a 32-byte Ed25519 seed", nameof(seed));
        _key = Key.Import(SignatureAlgorithm.Ed25519, seed, KeyBlobFormat.RawPrivateKey);
        PublicKey = _key.PublicKey.Export(KeyBlobFormat.RawPublicKey);
    }

    public byte[] PublicKey { get; }

    public byte[] Sign(byte[] message) => SignatureAlgorithm.Ed25519.Sign(_key, message);

    public void Dispose() => _key.Dispose();
}

/// <summary>Append side, called by the device-list service inside its transaction.</summary>
public interface IKtLog
{
    /// <summary>Append the leaf for an accepted list and store the new signed head. Must run inside the caller's transaction.</summary>
    Task AppendAsync(Guid userId, long version, byte[] listHash, long issuedAtMs, CancellationToken ct = default);
}

/// <summary>Read side. <c>viewer</c> is the authenticated user (only the test fork hook uses it).</summary>
public interface IKtService : IKtLog
{
    Task<KtTreeHeadDto> GetHeadAsync(Guid viewer, CancellationToken ct = default);
    Task<KtCheckpointDto> GetCheckpointAsync(Guid viewer, CancellationToken ct = default);
    Task<KtInclusionDto> GetInclusionAsync(Guid viewer, Guid userId, long version, long? treeSize, CancellationToken ct = default);
    Task<KtConsistencyDto> GetConsistencyAsync(Guid viewer, long from, long to, CancellationToken ct = default);
    Task<KtWitnessCosignatureDto> SubmitCosignatureAsync(SubmitKtCosignatureRequest request, CancellationToken ct = default);
    Task<KtTreeHeadDto> GetPublicHeadAsync(CancellationToken ct = default);
    Task<KtConsistencyDto> GetPublicConsistencyAsync(long from, long to, CancellationToken ct = default);
}

/// <summary>
/// Test-only split view (GDOT_TEST_HOOKS=1 in the Testing environment): every forked viewer sees the
/// real log plus one extra leaf of its own, so two forked viewers get same-size heads with different
/// roots — what a split-view attack by the server looks like.
/// </summary>
public sealed class KtForkHook
{
    private readonly ConcurrentDictionary<Guid, byte> _forked = new();

    public void Fork(IEnumerable<Guid> viewers)
    {
        foreach (var v in viewers) _forked[v] = 0;
    }

    public void Reset(IEnumerable<Guid> viewers)
    {
        foreach (var v in viewers) _forked.TryRemove(v, out _);
    }

    public bool IsForked(Guid viewer) => _forked.ContainsKey(viewer);
}
