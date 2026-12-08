using org.whispersystems.curve25519;

namespace GdotChat.Application.Security;

/// <summary>
/// XEdDSA verification over a libsignal Curve25519 identity key (32-byte Montgomery or 33-byte
/// DJB form). Used for signed prekeys today and the challenge login (Phase 1 step 6).
/// </summary>
public static class XEdDsa
{
    private static readonly Curve25519 Curve = Curve25519.getInstance(Curve25519.BEST);

    public static bool Verify(byte[] identityKeyPublic, byte[] message, byte[] signature)
    {
        if (signature.Length != 64) return false;
        try
        {
            return Curve.verifySignature(SignedPreKeySignature.ToMontgomeryPublic(identityKeyPublic), message, signature);
        }
        catch
        {
            return false;
        }
    }
}
