using NSec.Cryptography;

namespace GdotChat.Application.Federation;

public interface IFederationSigner
{
    bool IsConfigured { get; }
    byte[] PublicKey { get; }
    byte[] Sign(ReadOnlySpan<byte> data);
}

public sealed class DisabledFederationSigner : IFederationSigner
{
    public bool IsConfigured => false;
    public byte[] PublicKey { get; } = Array.Empty<byte>();
    public byte[] Sign(ReadOnlySpan<byte> data) =>
        throw new InvalidOperationException("Federation signing key is not configured because federation is disabled.");
}

public sealed class Ed25519FederationSigner : IFederationSigner, IDisposable
{
    private readonly Key _key;

    public Ed25519FederationSigner(byte[] seed)
    {
        if (seed.Length != 32)
            throw new ArgumentException("Federation signing key must be a 32-byte Ed25519 seed.", nameof(seed));
        _key = Key.Import(SignatureAlgorithm.Ed25519, seed, KeyBlobFormat.RawPrivateKey);
        PublicKey = _key.PublicKey.Export(KeyBlobFormat.RawPublicKey);
    }

    public bool IsConfigured => true;
    public byte[] PublicKey { get; }

    public byte[] Sign(ReadOnlySpan<byte> data) =>
        SignatureAlgorithm.Ed25519.Sign(_key, data);

    public void Dispose() => _key.Dispose();
}
