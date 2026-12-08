using NSec.Cryptography;

namespace GdotChat.Application.Security;

/// <summary>
/// Strict RFC 8032 Ed25519 verification (NSec / libsodium). The server is the final judge of
/// Ed25519 validity (decision 2026-12-06): clients use noble with zip215=false, which agrees on
/// every shared vector; if they ever disagree, what the server rejects never enters the log.
/// </summary>
public static class Ed25519Verify
{
    public const int PublicKeyLength = 32;
    public const int SignatureLength = 64;
    private static readonly SignatureAlgorithm Ed = SignatureAlgorithm.Ed25519;

    public static bool Verify(byte[] publicKey, byte[] message, byte[] signature)
    {
        if (publicKey.Length != PublicKeyLength || signature.Length != SignatureLength) return false;
        try
        {
            if (!PublicKey.TryImport(Ed, publicKey, KeyBlobFormat.RawPublicKey, out var pk) || pk is null) return false;
            return Ed.Verify(pk, message, signature);
        }
        catch
        {
            return false;
        }
    }
}
