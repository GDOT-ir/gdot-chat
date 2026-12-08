using System.Buffers.Binary;
using System.Text;

namespace GdotChat.Application.Identity;

/// <summary>
/// Bytes signed by a device to log in (Phase 1 step 6, SEC-08), twice: XEdDSA with its Signal
/// identity key AND ECDSA P-256 with its hardware DSK.
///   "gdot-login-v1" || nonce(32) || deviceId(16, RFC 4122 byte order) || u16 BE len(origin) || origin (UTF-8) || issuedAtMs (i64 BE)
/// Twin: lib/auth/challenge-login.ts (locked by test-vectors/identity/login-v1.json).
/// </summary>
public static class LoginChallengeMessage
{
    public const string Domain = "gdot-login-v1";
    public const int NonceLength = 32;

    public static byte[] Build(byte[] nonce, Guid deviceId, string origin, long issuedAtMs)
    {
        if (nonce.Length != NonceLength) throw new ArgumentException("nonce must be 32 bytes", nameof(nonce));
        var domain = Encoding.UTF8.GetBytes(Domain);
        var originBytes = Encoding.UTF8.GetBytes(origin);
        if (originBytes.Length > ushort.MaxValue) throw new ArgumentException("origin too long", nameof(origin));
        var buf = new byte[domain.Length + NonceLength + 16 + 2 + originBytes.Length + 8];
        var o = 0;
        domain.CopyTo(buf, o); o += domain.Length;
        nonce.CopyTo(buf, o); o += NonceLength;
        DeviceListCodec.GuidToBytes(deviceId).CopyTo(buf, o); o += 16;
        BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(o), (ushort)originBytes.Length); o += 2;
        originBytes.CopyTo(buf, o); o += originBytes.Length;
        BinaryPrimitives.WriteInt64BigEndian(buf.AsSpan(o), issuedAtMs);
        return buf;
    }
}
