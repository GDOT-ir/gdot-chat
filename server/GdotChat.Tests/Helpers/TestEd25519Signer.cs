using System.Security.Cryptography;
using NSec.Cryptography;

namespace GdotChat.Tests.Helpers;

/// <summary>
/// Deterministic or random real RFC 8032 Ed25519 signer for tests (SEC-83), replacing dummy
/// zero/random 64-byte arrays so positive tests exercise genuine cryptographic signatures.
/// </summary>
public sealed class TestEd25519Signer : IDisposable
{
    private readonly Key _key;

    public TestEd25519Signer(byte[]? seed32 = null)
    {
        var seed = seed32 ?? RandomNumberGenerator.GetBytes(32);
        if (seed.Length != 32)
            throw new ArgumentException("Ed25519 seed must be 32 bytes.", nameof(seed32));
        _key = Key.Import(SignatureAlgorithm.Ed25519, seed, KeyBlobFormat.RawPrivateKey);
        PublicKeyBytes = _key.PublicKey.Export(KeyBlobFormat.RawPublicKey);
    }

    public static TestEd25519Signer FromLabel(string label) =>
        new(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(label)));

    public byte[] PublicKeyBytes { get; }
    public string PublicKeyBase64 => Convert.ToBase64String(PublicKeyBytes);

    public byte[] Sign(ReadOnlySpan<byte> message) => SignatureAlgorithm.Ed25519.Sign(_key, message);
    public string SignBase64(ReadOnlySpan<byte> message) => Convert.ToBase64String(Sign(message));

    public static byte[] SignWithLabel(string label, ReadOnlySpan<byte> message)
    {
        using var s = FromLabel(label);
        return s.Sign(message);
    }

    public void Dispose() => _key.Dispose();
}
