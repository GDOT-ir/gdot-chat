using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Identity;
using NSec.Cryptography;

namespace GdotChat.Application.SealedSender;

public interface ISenderCertSigner
{
    byte[] PublicKey { get; }
    byte[] Sign(byte[] body);
    byte[] LibSignalTrustRootPublicKey { get; }
    byte[] IssueLibSignalSenderCertificate(
        Guid senderUuid,
        int senderDeviceId,
        byte[] senderIdentityPublicKey,
        long expiresAtUnixMs,
        string? senderE164 = null);
}

public sealed class Ed25519SenderCertSigner : ISenderCertSigner, IDisposable
{
    private readonly Key _key;
    private readonly LibSignalSenderCertBuilder _libSignalBuilder;

    public Ed25519SenderCertSigner(byte[] seed)
    {
        if (seed.Length != 32)
            throw new ArgumentException("Sender-cert signing key must be a 32-byte Ed25519 seed", nameof(seed));
        _key = Key.Import(SignatureAlgorithm.Ed25519, seed, KeyBlobFormat.RawPrivateKey);
        PublicKey = _key.PublicKey.Export(KeyBlobFormat.RawPublicKey);
        _libSignalBuilder = new LibSignalSenderCertBuilder(seed);
    }

    public byte[] PublicKey { get; }

    public byte[] LibSignalTrustRootPublicKey => _libSignalBuilder.TrustRootPublicKeyDjb;

    public byte[] Sign(byte[] body) => SignatureAlgorithm.Ed25519.Sign(_key, body);

    public byte[] IssueLibSignalSenderCertificate(
        Guid senderUuid,
        int senderDeviceId,
        byte[] senderIdentityPublicKey,
        long expiresAtUnixMs,
        string? senderE164 = null) =>
        _libSignalBuilder.IssueSenderCertificate(
            senderUuid,
            senderDeviceId,
            senderIdentityPublicKey,
            expiresAtUnixMs,
            senderE164);

    public void Dispose() => _key.Dispose();
}

/// <summary>
/// Binary codec for Round 6 sender certificates and delivery/upload key hashing.
/// Mirrors <c>lib/crypto/sealed-sender.ts</c>.
///
/// Format (<c>gdot/sender-cert/v1</c>):
///   body = "gdot/sender-cert/v1" (19) || serverId (16) || userId (16) || deviceId (16)
///          || identityKey (32) || listVersion (u64 BE) || issuedAtMs (i64 BE) || expiresAtMs (i64 BE)
///   cert = body (123 bytes) || ed25519_sig (64 bytes) = 187 bytes.
/// </summary>
public static class SenderCertCodec
{
    public const string CertDomain = "gdot/sender-cert/v1";
    public const string DeliveryKeyDomain = "gdot/delivery-key/v1";
    public const string UploadTokenDomain = "gdot/upload-token/v1";

    public const int BodyLength = 19 + 16 + 16 + 16 + 32 + 8 + 8 + 8; // 123
    public const int SignatureLength = 64;
    public const int TotalLength = BodyLength + SignatureLength; // 187

    public static byte[] ResolveServerIdBytes(string serverId)
    {
        if (Guid.TryParse(serverId, out var g))
            return DeviceListCodec.GuidToBytes(g);
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(serverId.Trim().ToLowerInvariant()));
        return hash[..16];
    }

    /// <summary>Normalize a 33-byte Signal key (0x05 prefix) or 32-byte raw X25519 key to 32 bytes.</summary>
    public static byte[] NormalizeIdentityKey32(byte[] key)
    {
        if (key.Length == 32) return key;
        if (key.Length == 33 && key[0] == 0x05) return key[1..];
        throw new ArgumentException($"Identity key must be 32 or 33 (0x05-prefixed) bytes, got {key.Length}", nameof(key));
    }

    public static byte[] EncodeBody(
        byte[] serverId16,
        Guid userId,
        Guid deviceId,
        byte[] identityKey32,
        ulong listVersion,
        long issuedAtMs,
        long expiresAtMs)
    {
        if (serverId16.Length != 16) throw new ArgumentException("serverId16 must be 16 bytes", nameof(serverId16));
        if (identityKey32.Length != 32) throw new ArgumentException("identityKey32 must be 32 bytes", nameof(identityKey32));

        var domain = Encoding.ASCII.GetBytes(CertDomain);
        var buf = new byte[BodyLength];
        var o = 0;
        domain.CopyTo(buf, o); o += domain.Length;
        serverId16.CopyTo(buf, o); o += 16;
        DeviceListCodec.GuidToBytes(userId).CopyTo(buf, o); o += 16;
        DeviceListCodec.GuidToBytes(deviceId).CopyTo(buf, o); o += 16;
        identityKey32.CopyTo(buf, o); o += 32;
        BinaryPrimitives.WriteUInt64BigEndian(buf.AsSpan(o), listVersion); o += 8;
        BinaryPrimitives.WriteInt64BigEndian(buf.AsSpan(o), issuedAtMs); o += 8;
        BinaryPrimitives.WriteInt64BigEndian(buf.AsSpan(o), expiresAtMs);
        return buf;
    }

    public static byte[] Issue(
        ISenderCertSigner signer,
        string serverId,
        Guid userId,
        Guid deviceId,
        byte[] identityKeyPublic,
        long listVersion,
        long issuedAtMs,
        long expiresAtMs)
    {
        var body = EncodeBody(
            ResolveServerIdBytes(serverId),
            userId,
            deviceId,
            NormalizeIdentityKey32(identityKeyPublic),
            checked((ulong)Math.Max(0, listVersion)),
            issuedAtMs,
            expiresAtMs);
        var sig = signer.Sign(body);
        var cert = new byte[TotalLength];
        body.CopyTo(cert, 0);
        sig.CopyTo(cert, BodyLength);
        return cert;
    }

    public static byte[] HashDeliveryAccessKey(byte[] rawKey)
    {
        var prefix = Encoding.ASCII.GetBytes(DeliveryKeyDomain);
        var buf = new byte[prefix.Length + rawKey.Length];
        prefix.CopyTo(buf, 0);
        rawKey.CopyTo(buf, prefix.Length);
        return SHA256.HashData(buf);
    }

    public static byte[] HashUploadToken(byte[] rawToken)
    {
        var prefix = Encoding.ASCII.GetBytes(UploadTokenDomain);
        var buf = new byte[prefix.Length + rawToken.Length];
        prefix.CopyTo(buf, 0);
        rawToken.CopyTo(buf, prefix.Length);
        return SHA256.HashData(buf);
    }

    public static bool FixedTimeHashEquals(byte[]? expectedHash, byte[] candidateHash) =>
        expectedHash is { Length: 32 } &&
        candidateHash.Length == 32 &&
        CryptographicOperations.FixedTimeEquals(expectedHash, candidateHash);

    /// <summary>
    /// Shared constant-time verifier for raw 16-byte delivery access keys (1:1 S2S, group S2S, and anonymous sealed sender).
    /// </summary>
    public static bool VerifyRawDeliveryAccessKey(byte[]? expectedHash, string? accessKeyBase64)
    {
        if (expectedHash is not { Length: 32 } || string.IsNullOrWhiteSpace(accessKeyBase64))
            return false;
        byte[] rawKey;
        try { rawKey = Convert.FromBase64String(accessKeyBase64); }
        catch (FormatException) { return false; }
        if (rawKey.Length != 16)
            return false;
        var candidateHash = HashDeliveryAccessKey(rawKey);
        return FixedTimeHashEquals(expectedHash, candidateHash);
    }
}
