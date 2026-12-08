using System.Security.Cryptography;

namespace GdotChat.Application.Security;

/// <summary>ECDSA P-256 / SHA-256, IEEE P1363 (r||s) signatures; uncompressed SEC1 keys; high-S accepted.</summary>
public static class P256Verify
{
    public const int PublicKeyLength = 65;
    public const int SignatureLength = 64;

    public static bool Verify(byte[] publicKey, byte[] message, byte[] signature)
    {
        if (publicKey.Length != PublicKeyLength || publicKey[0] != 0x04 || signature.Length != SignatureLength) return false;
        try
        {
            using var ec = Import(publicKey);
            return ec.VerifyData(message, signature, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        }
        catch (CryptographicException)
        {
            return false;
        }
    }

    public static bool IsValidPublicKey(byte[] publicKey)
    {
        if (publicKey.Length != PublicKeyLength || publicKey[0] != 0x04) return false;
        try
        {
            using var _ = Import(publicKey);
            return true;
        }
        catch (CryptographicException)
        {
            return false;
        }
    }

    private static ECDsa Import(byte[] uncompressed)
    {
        var p = new ECParameters
        {
            Curve = ECCurve.NamedCurves.nistP256,
            Q = new ECPoint { X = uncompressed[1..33], Y = uncompressed[33..65] },
        };
        p.Validate();
        return ECDsa.Create(p); // throws for points not on the curve
    }
}
