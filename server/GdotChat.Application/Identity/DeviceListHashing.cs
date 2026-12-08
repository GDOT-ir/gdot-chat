using System.Security.Cryptography;
using System.Text;

namespace GdotChat.Application.Identity;

/// <summary>Hashes and domain-separated signing messages — mirror of <c>lib/identity/hash.ts</c>.</summary>
public static class DeviceListHashing
{
    public const string DomainListHash = "gdot/dl/v1";
    public const string DomainListSig = "gdot/dl-sig/v1";
    public const string DomainUskCert = "gdot/usk/v1";
    public const string DomainDskCert = "gdot/dsk/v1";
    public const string DomainDskEndorse = "gdot/dsk-endorse/v1";

    private static byte[] Concat(params byte[][] parts)
    {
        var o = new byte[parts.Sum(p => p.Length)];
        var off = 0;
        foreach (var p in parts)
        {
            Buffer.BlockCopy(p, 0, o, off, p.Length);
            off += p.Length;
        }
        return o;
    }

    private static byte[] Ascii(string s) => Encoding.ASCII.GetBytes(s);

    /// <summary>listHash = SHA-256("gdot/dl/v1" || body).</summary>
    public static byte[] ListHash(byte[] body) => SHA256.HashData(Concat(Ascii(DomainListHash), body));

    public static byte[] ListSigMessage(byte[] body) => Concat(Ascii(DomainListSig), ListHash(body));

    public static byte[] UskCertMessage(Guid accountId, byte[] uskPublic) =>
        Concat(Ascii(DomainUskCert), DeviceListCodec.GuidToBytes(accountId), uskPublic);

    public static byte[] DskCertMessage(Guid accountId, Guid deviceId, byte[] dskPublic, byte[] identityKey, HwLevel hw) =>
        Concat(Ascii(DomainDskCert), DeviceListCodec.GuidToBytes(accountId), DeviceListCodec.GuidToBytes(deviceId),
            dskPublic, identityKey, [(byte)hw]);

    public static byte[] DskEndorseMessage(Guid accountId, Guid endorserDeviceId, Guid deviceId, byte[] dskPublic,
        byte[] identityKey, HwLevel hw) =>
        Concat(Ascii(DomainDskEndorse), DeviceListCodec.GuidToBytes(accountId), DeviceListCodec.GuidToBytes(endorserDeviceId),
            DeviceListCodec.GuidToBytes(deviceId), dskPublic, identityKey, [(byte)hw]);
}
