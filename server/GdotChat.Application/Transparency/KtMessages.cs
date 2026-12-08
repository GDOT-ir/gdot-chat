using System.Buffers.Binary;
using System.Text;
using GdotChat.Application.Identity;

namespace GdotChat.Application.Transparency;

/// <summary>Byte formats signed / hashed by the KT log. Mirrors <c>lib/identity/kt-verifier.ts</c>.</summary>
public static class KtMessages
{
    public const string LeafDomain = "gdot/kt-leaf/v1";
    public const string SthDomain = "gdot/kt-sth/v1";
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
