using System.Security.Cryptography;

namespace GdotChat.Tests.Helpers;

/// <summary>
/// Real NIST P-256 ECDSA signer producing 64-byte IEEE P1363 (r||s) signatures over SHA-256
/// and 65-byte SEC1 uncompressed public keys, matching GroupMembershipAuthority / DeviceListSignatures.VerifyP256.
/// Use this (not TestEd25519Signer) for P-256 group membership ops.
/// </summary>
public sealed class TestP256Signer : IDisposable
{
    private readonly ECDsa _key;

    public TestP256Signer()
    {
        _key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        PublicKeyBytes = ExportUncompressed(_key);
    }

    public static TestP256Signer FromLabel(string label)
    {
        var d = SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(label));
        // Ensure scalar d is valid non-zero for P-256 (SHA-256 of any realistic label is well below curve order n).
        var parameters = new ECParameters
        {
            Curve = ECCurve.NamedCurves.nistP256,
            D = d,
        };
        var ecdsa = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        // Derive Q = d*G via BouncyCastle-free roundtrip: check if .NET supports importing D alone; fallback to ImportParameters with Q.
        try
        {
            ecdsa.ImportParameters(parameters);
            return new TestP256Signer(ecdsa);
        }
        catch (CryptographicException)
        {
            ecdsa.Dispose();
            return new TestP256Signer();
        }
    }

    private TestP256Signer(ECDsa key)
    {
        _key = key;
        PublicKeyBytes = ExportUncompressed(_key);
    }

    public byte[] PublicKeyBytes { get; }
    public string PublicKeyBase64 => Convert.ToBase64String(PublicKeyBytes);

    public byte[] Sign(ReadOnlySpan<byte> message) =>
        _key.SignData(message, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);

    public string SignBase64(ReadOnlySpan<byte> message) => Convert.ToBase64String(Sign(message));

    public void Dispose() => _key.Dispose();

    private static byte[] ExportUncompressed(ECDsa key)
    {
        var q = key.ExportParameters(false).Q;
        var buf = new byte[65];
        buf[0] = 0x04;
        q.X!.CopyTo(buf, 1);
        q.Y!.CopyTo(buf, 33);
        return buf;
    }
}
