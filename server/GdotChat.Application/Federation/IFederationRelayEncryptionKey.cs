using System.Security.Cryptography;
using System.Text;
using NSec.Cryptography;

namespace GdotChat.Application.Federation;

/// <summary>
/// D-04 Option A+: server X25519 keypair used to decrypt destination-encrypted S2S relay envelopes.
/// </summary>
public interface IFederationRelayEncryptionKey
{
    bool IsConfigured { get; }
    byte[] PublicKey { get; }
    byte[] DeriveSharedSecret(ReadOnlySpan<byte> peerEphemeralPublicKey);
}

public sealed class DisabledFederationRelayEncryptionKey : IFederationRelayEncryptionKey
{
    public bool IsConfigured => false;
    public byte[] PublicKey { get; } = Array.Empty<byte>();
    public byte[] DeriveSharedSecret(ReadOnlySpan<byte> peerEphemeralPublicKey) =>
        throw new InvalidOperationException("Federation relay encryption key is not configured.");
}

public sealed class X25519FederationRelayEncryptionKey : IFederationRelayEncryptionKey, IDisposable
{
    private static readonly byte[] HkdfSalt = Encoding.UTF8.GetBytes("gdot-s2s-relay-x25519-salt-v1");
    private static readonly byte[] HkdfInfo = Encoding.UTF8.GetBytes("gdot-s2s-relay-x25519-v1");

    private readonly Key _key;

    public X25519FederationRelayEncryptionKey(byte[] rawPrivateKey32)
    {
        if (rawPrivateKey32.Length != 32)
            throw new ArgumentException("Relay encryption key must be a 32-byte X25519 private key.", nameof(rawPrivateKey32));

        _key = Key.Import(KeyAgreementAlgorithm.X25519, rawPrivateKey32, KeyBlobFormat.RawPrivateKey);
        PublicKey = _key.PublicKey.Export(KeyBlobFormat.RawPublicKey);
    }

    public static X25519FederationRelayEncryptionKey FromEd25519Seed(ReadOnlySpan<byte> ed25519Seed)
    {
        if (ed25519Seed.Length != 32)
            throw new ArgumentException("Ed25519 seed must be 32 bytes.", nameof(ed25519Seed));

        var derived = new byte[32];
        try
        {
            HKDF.DeriveKey(HashAlgorithmName.SHA256, ed25519Seed, derived, HkdfSalt, HkdfInfo);
            return new X25519FederationRelayEncryptionKey(derived);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(derived);
        }
    }

    public bool IsConfigured => true;
    public byte[] PublicKey { get; }

    public byte[] DeriveSharedSecret(ReadOnlySpan<byte> peerEphemeralPublicKey)
    {
        if (peerEphemeralPublicKey.Length != 32)
            throw new ArgumentException("Ephemeral X25519 public key must be 32 bytes.", nameof(peerEphemeralPublicKey));

        var pub = NSec.Cryptography.PublicKey.Import(
            KeyAgreementAlgorithm.X25519,
            peerEphemeralPublicKey,
            KeyBlobFormat.RawPublicKey);

        using var secret = KeyAgreementAlgorithm.X25519.Agree(_key, pub)
            ?? throw new CryptographicException("X25519 key agreement rejected peer public key.");

        return KeyDerivationAlgorithm.HkdfSha256.DeriveBytes(
            secret,
            peerEphemeralPublicKey,
            RelayEnvelopeCrypto.AeadHkdfInfo,
            32);
    }

    public void Dispose() => _key.Dispose();
}
