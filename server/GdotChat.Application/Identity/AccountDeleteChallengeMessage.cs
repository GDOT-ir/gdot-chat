using System.Buffers.Binary;
using System.Text;

namespace GdotChat.Application.Identity;

/// <summary>
/// SEC-24: domain-separated bytes signed by the calling active device to authorize permanent
/// account deletion, twice: XEdDSA with its Signal identity key AND ECDSA P-256 with its
/// hardware DSK.
///   "gdot-account-delete-v1" || nonce(32) || userId(16) || deviceId(16) || u16 BE len(origin) || origin || issuedAtMs (i64 BE)
/// Separate from <see cref="LoginChallengeMessage"/> so login signatures cannot be replayed to
/// delete an account and delete signatures cannot be replayed to log in.
/// Twin: lib/auth/challenge-login.ts (accountDeleteChallengeMessage).
/// </summary>
public static class AccountDeleteChallengeMessage
{
    public const string Domain = "gdot-account-delete-v1";
    public const int NonceLength = LoginChallengeMessage.NonceLength;

    public static byte[] Build(byte[] nonce, Guid userId, Guid deviceId, string origin, long issuedAtMs)
    {
        if (nonce.Length != NonceLength) throw new ArgumentException("nonce must be 32 bytes", nameof(nonce));
        var domain = Encoding.UTF8.GetBytes(Domain);
        var originBytes = Encoding.UTF8.GetBytes(origin);
        if (originBytes.Length > ushort.MaxValue) throw new ArgumentException("origin too long", nameof(origin));
        var buf = new byte[domain.Length + NonceLength + 16 + 16 + 2 + originBytes.Length + 8];
        var o = 0;
        domain.CopyTo(buf, o); o += domain.Length;
        nonce.CopyTo(buf, o); o += NonceLength;
        DeviceListCodec.GuidToBytes(userId).CopyTo(buf, o); o += 16;
        DeviceListCodec.GuidToBytes(deviceId).CopyTo(buf, o); o += 16;
        BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(o), (ushort)originBytes.Length); o += 2;
        originBytes.CopyTo(buf, o); o += originBytes.Length;
        BinaryPrimitives.WriteInt64BigEndian(buf.AsSpan(o), issuedAtMs);
        return buf;
    }
}
