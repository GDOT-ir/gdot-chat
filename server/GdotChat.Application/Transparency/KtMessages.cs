using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Identity;
using NSec.Cryptography;

namespace GdotChat.Application.Transparency;

/// <summary>Byte formats signed / hashed by the KT log. Mirrors <c>lib/identity/kt-verifier.ts</c> and <c>kt-witness-verifier.ts</c>.</summary>
public static class KtMessages
{
    public const string LeafDomain = "gdot/kt-leaf/v1";
    public const string SthDomain = "gdot/kt-sth/v1";
    public const string WitnessDomain = "gdot/kt-witness/v1";
    public const string PhantomDomain = "gdot/kt-test-phantom/v1";

    /// <summary>"gdot/kt-leaf/v1" || accountId(16, RFC 4122 order) || version u64 BE || listHash(32) || issuedAt i64 BE.</summary>
    public static byte[] LeafData(Guid accountId, long version, byte[] listHash, long issuedAtMs)
    {
        if (listHash.Length != 32) throw new ArgumentException("listHash must be 32 bytes", nameof(listHash));
        var domain = Encoding.ASCII.GetBytes(LeafDomain);
        var buf = new byte[domain.Length + 16 + 8 + 32 + 8];
        var o = 0;
        domain.CopyTo(buf, o); o += domain.Length;
        DeviceListCodec.GuidToBytes(accountId).CopyTo(buf, o); o += 16;
        BinaryPrimitives.WriteUInt64BigEndian(buf.AsSpan(o), checked((ulong)version)); o += 8;
        listHash.CopyTo(buf, o); o += 32;
        BinaryPrimitives.WriteInt64BigEndian(buf.AsSpan(o), issuedAtMs);
        return buf;
    }

    public static byte[] LeafHash(Guid accountId, long version, byte[] listHash, long issuedAtMs) =>
        MerkleTree.LeafHash(LeafData(accountId, version, listHash, issuedAtMs));

    /// <summary>"gdot/kt-sth/v1" || treeSize u64 BE || root(32) || issuedAt i64 BE.</summary>
    public static byte[] SthMessage(long treeSize, byte[] root, long issuedAtMs)
    {
        if (root.Length != 32) throw new ArgumentException("root must be 32 bytes", nameof(root));
        var domain = Encoding.ASCII.GetBytes(SthDomain);
        var buf = new byte[domain.Length + 8 + 32 + 8];
        var o = 0;
        domain.CopyTo(buf, o); o += domain.Length;
        BinaryPrimitives.WriteUInt64BigEndian(buf.AsSpan(o), checked((ulong)treeSize)); o += 8;
        root.CopyTo(buf, o); o += 32;
        BinaryPrimitives.WriteInt64BigEndian(buf.AsSpan(o), issuedAtMs);
        return buf;
    }

    /// <summary>
    /// Round 6 Part 6b: "gdot/kt-witness/v1" || serverId(16, RFC 4122) || treeSize(u64 BE) || root(32) || sthIssuedAt(i64 BE) || cosignedAt(i64 BE).
    /// </summary>
    public static byte[] WitnessCosigMessage(Guid serverId, long treeSize, byte[] root, long sthIssuedAtMs, long cosignedAtMs)
    {
        if (root.Length != 32) throw new ArgumentException("root must be 32 bytes", nameof(root));
        var domain = Encoding.ASCII.GetBytes(WitnessDomain);
        var buf = new byte[domain.Length + 16 + 8 + 32 + 8 + 8];
        var o = 0;
        domain.CopyTo(buf, o); o += domain.Length;
        DeviceListCodec.GuidToBytes(serverId).CopyTo(buf, o); o += 16;
        BinaryPrimitives.WriteUInt64BigEndian(buf.AsSpan(o), checked((ulong)treeSize)); o += 8;
        root.CopyTo(buf, o); o += 32;
        BinaryPrimitives.WriteInt64BigEndian(buf.AsSpan(o), sthIssuedAtMs); o += 8;
        BinaryPrimitives.WriteInt64BigEndian(buf.AsSpan(o), cosignedAtMs);
        return buf;
    }

    public static bool VerifyWitnessCosignature(
        byte[] witnessPublicKey,
        Guid serverId,
        long treeSize,
        byte[] root,
        long sthIssuedAtMs,
        long cosignedAtMs,
        byte[] signature)
    {
        if (witnessPublicKey.Length != 32 || root.Length != 32 || signature.Length != 64) return false;
        if (treeSize < 0 || sthIssuedAtMs < 0 || cosignedAtMs < 0) return false;
        try
        {
            var pk = PublicKey.Import(SignatureAlgorithm.Ed25519, witnessPublicKey, KeyBlobFormat.RawPublicKey);
            var msg = WitnessCosigMessage(serverId, treeSize, root, sthIssuedAtMs, cosignedAtMs);
            return SignatureAlgorithm.Ed25519.Verify(pk, msg, signature);
        }
        catch
        {
            return false;
        }
    }

    /// <summary>Deterministic server UUID matching ServerInfoController.ResolveServerId.</summary>
    public static Guid ResolveServerIdGuid(string? configured, byte[] ktPublicKey)
    {
        if (!string.IsNullOrWhiteSpace(configured) && Guid.TryParse(configured.Trim(), out var parsed))
            return parsed;

        var prefix = Encoding.UTF8.GetBytes("gdot/server-id/v1");
        var material = !string.IsNullOrWhiteSpace(configured)
            ? Encoding.UTF8.GetBytes(configured.Trim().ToLowerInvariant())
            : ktPublicKey;
        var buf = new byte[prefix.Length + material.Length];
        Buffer.BlockCopy(prefix, 0, buf, 0, prefix.Length);
        Buffer.BlockCopy(material, 0, buf, prefix.Length, material.Length);
        var hash = SHA256.HashData(buf);
        var bytes = hash[..16];
        bytes[6] = (byte)((bytes[6] & 0x0F) | 0x50);
        bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
        return new Guid(bytes);
    }

    /// <summary>Test hook only: the extra leaf a forked viewer sees.</summary>
    public static byte[] PhantomLeafHash(Guid viewerUserId)
    {
        var domain = Encoding.ASCII.GetBytes(PhantomDomain);
        var buf = new byte[domain.Length + 16];
        domain.CopyTo(buf, 0);
        DeviceListCodec.GuidToBytes(viewerUserId).CopyTo(buf, domain.Length);
        return MerkleTree.LeafHash(buf);
    }
}
