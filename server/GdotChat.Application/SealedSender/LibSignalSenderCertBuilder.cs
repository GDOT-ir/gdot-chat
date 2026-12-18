using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Security;
using NSec.Cryptography;

namespace GdotChat.Application.SealedSender;

/// <summary>
/// Builds official libsignal-compatible protobuf <c>ServerCertificate</c> and <c>SenderCertificate</c>
/// structures signed with Curve25519 XEdDSA so clients running native libsignal (Option 3) can
/// validate them with <c>CertificateValidator</c> / <c>SenderCertificate.validate</c>.
/// </summary>
public sealed class LibSignalSenderCertBuilder
{
    private const byte DjbType = 0x05;

    private readonly byte[] _trustRootPrivateKey;
    private readonly byte[] _serverSigningPrivateKey;
    private readonly byte[] _serverCertificateBytes;

    public byte[] TrustRootPublicKeyDjb { get; }
    public byte[] ServerSigningPublicKeyDjb { get; }
    public int ServerKeyId { get; }

    public LibSignalSenderCertBuilder(byte[] seed, int serverKeyId = 1)
    {
        if (seed.Length != 32)
            throw new ArgumentException("Seed must be 32 bytes", nameof(seed));

        ServerKeyId = serverKeyId;
        (_trustRootPrivateKey, TrustRootPublicKeyDjb) = DeriveCurve25519KeyPair("gdot/libsignal-trust-root/v1", seed);
        (_serverSigningPrivateKey, ServerSigningPublicKeyDjb) = DeriveCurve25519KeyPair("gdot/libsignal-server-cert/v1", seed);
        _serverCertificateBytes = BuildServerCertificate(serverKeyId, ServerSigningPublicKeyDjb, _trustRootPrivateKey);
    }

    public byte[] ServerCertificateBytes => (byte[])_serverCertificateBytes.Clone();

    public byte[] IssueSenderCertificate(
        Guid senderUuid,
        int senderDeviceId,
        byte[] senderIdentityPublicKey,
        long expiresAtUnixMs,
        string? senderE164 = null)
    {
        if (senderDeviceId is < 1 or > 127)
            throw new ArgumentOutOfRangeException(nameof(senderDeviceId), "libsignal deviceId must be in 1..127");

        var identityDjb = ToDjbPublicKey(senderIdentityPublicKey);
        var certBody = EncodeSenderCertificateBody(
            senderUuid: senderUuid.ToString("D"),
            senderDeviceId: (uint)senderDeviceId,
            expiresMs: (ulong)expiresAtUnixMs,
            identityKeyDjb: identityDjb,
            serverCertificateBytes: _serverCertificateBytes,
            senderE164: senderE164);

        var signature = SignedPreKeySignature.Sign(_serverSigningPrivateKey, certBody);
        return EncodeEnvelope(certBody, signature);
    }

    private static byte[] BuildServerCertificate(int keyId, byte[] serverPubDjb, byte[] trustRootPriv)
    {
        using var ms = new MemoryStream();
        WriteVarintField(ms, 1, (ulong)keyId);
        WriteBytesField(ms, 2, serverPubDjb);
        var body = ms.ToArray();
        var sig = SignedPreKeySignature.Sign(trustRootPriv, body);
        return EncodeEnvelope(body, sig);
    }

    private static byte[] EncodeSenderCertificateBody(
        string senderUuid,
        uint senderDeviceId,
        ulong expiresMs,
        byte[] identityKeyDjb,
        byte[] serverCertificateBytes,
        string? senderE164 = null)
    {
        using var ms = new MemoryStream();
        // Field 1: senderE164 (optional string; carries GDOT userId UUID when senderUuid is deviceId)
        if (!string.IsNullOrEmpty(senderE164))
            WriteBytesField(ms, 1, Encoding.UTF8.GetBytes(senderE164));
        // Field 2: senderDevice (uint32 varint)
        WriteVarintField(ms, 2, senderDeviceId);
        // Field 3: expires (fixed64 little-endian ms)
        WriteFixed64Field(ms, 3, expiresMs);
        // Field 4: identityKey (bytes, 33-byte 0x05-prefixed)
        WriteBytesField(ms, 4, identityKeyDjb);
        // Field 5: signer (serialized ServerCertificate)
        WriteBytesField(ms, 5, serverCertificateBytes);
        // Field 6: senderUuidString (string)
        WriteBytesField(ms, 6, Encoding.UTF8.GetBytes(senderUuid));
        return ms.ToArray();
    }

    private static byte[] EncodeEnvelope(byte[] certificateBody, byte[] signature)
    {
        using var ms = new MemoryStream();
        WriteBytesField(ms, 1, certificateBody);
        WriteBytesField(ms, 2, signature);
        return ms.ToArray();
    }

    private static byte[] ToDjbPublicKey(byte[] key)
    {
        if (key.Length == 33 && key[0] == DjbType)
            return key;
        if (key.Length == 32)
        {
            var djb = new byte[33];
            djb[0] = DjbType;
            Buffer.BlockCopy(key, 0, djb, 1, 32);
            return djb;
        }
        throw new ArgumentException($"Identity public key must be 32 or 33 bytes, got {key.Length}");
    }

    private static (byte[] PrivateKey, byte[] PublicKeyDjb) DeriveCurve25519KeyPair(string domain, byte[] seed)
    {
        var prefix = Encoding.UTF8.GetBytes(domain);
        var buf = new byte[prefix.Length + seed.Length];
        Buffer.BlockCopy(prefix, 0, buf, 0, prefix.Length);
        Buffer.BlockCopy(seed, 0, buf, prefix.Length, seed.Length);
        var priv = SHA256.HashData(buf);
        // Standard Curve25519 clamping
        priv[0] &= 248;
        priv[31] &= 127;
        priv[31] |= 64;

        using var key = Key.Import(KeyAgreementAlgorithm.X25519, priv, KeyBlobFormat.RawPrivateKey);
        var pubRaw = key.PublicKey.Export(KeyBlobFormat.RawPublicKey);
        var pubDjb = new byte[33];
        pubDjb[0] = DjbType;
        Buffer.BlockCopy(pubRaw, 0, pubDjb, 1, 32);
        return (priv, pubDjb);
    }

    private static void WriteVarint(Stream s, ulong value)
    {
        while (value >= 0x80)
        {
            s.WriteByte((byte)((value & 0x7F) | 0x80));
            value >>= 7;
        }
        s.WriteByte((byte)value);
    }

    private static void WriteVarintField(Stream s, int fieldNumber, ulong value)
    {
        WriteVarint(s, (ulong)((fieldNumber << 3) | 0));
        WriteVarint(s, value);
    }

    private static void WriteFixed64Field(Stream s, int fieldNumber, ulong value)
    {
        WriteVarint(s, (ulong)((fieldNumber << 3) | 1));
        Span<byte> buf = stackalloc byte[8];
        BinaryPrimitives.WriteUInt64LittleEndian(buf, value);
        s.Write(buf);
    }

    private static void WriteBytesField(Stream s, int fieldNumber, byte[] data)
    {
        WriteVarint(s, (ulong)((fieldNumber << 3) | 2));
        WriteVarint(s, (ulong)data.Length);
        s.Write(data, 0, data.Length);
    }
}
