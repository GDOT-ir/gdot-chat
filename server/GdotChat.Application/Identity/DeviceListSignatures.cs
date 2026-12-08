using GdotChat.Application.Security;

namespace GdotChat.Application.Identity;

/// <summary>
/// Verification of list signatures and certificates — mirror of <c>lib/identity/signatures.ts</c>.
/// Ed25519 via NSec (libsodium, strict RFC 8032); P-256 ECDSA via the built-in
/// <see cref="ECDsa"/> with SHA-256 and IEEE P1363 (r||s) signatures; high-S accepted.
/// The server only ever verifies: it holds no identity private keys.
/// </summary>
public static class DeviceListSignatures
{
    public static bool VerifyEd25519(byte[] publicKey, byte[] message, byte[] sig) =>
        Ed25519Verify.Verify(publicKey, message, sig);

    public static bool VerifyP256(byte[] publicKey, byte[] message, byte[] sig) =>
        P256Verify.Verify(publicKey, message, sig);

    public static bool IsValidP256Public(byte[] publicKey) => P256Verify.IsValidPublicKey(publicKey);

    public static bool IsActiveAt(DeviceListEntry d, long atMs) =>
        d.State == DeviceListDeviceState.ACTIVE || (d.ActivatesAt is { } at && atMs >= at);

    /// <summary>Verify list signature(s) with keys the caller already trusts (pinned MIK, DSKs active in prev).</summary>
    public static bool VerifyListSignatures(SignedDeviceList signed, byte[]? pinnedMik, Func<Guid, byte[]?> dskPublicFor)
    {
        var msg = DeviceListHashing.ListSigMessage(signed.Body);
        var s = signed.Signer;
        switch (s.Kind)
        {
            case ListSignerKind.MIK:
                return pinnedMik is not null && signed.Sigs.Count == 1 && VerifyEd25519(pinnedMik, msg, signed.Sigs[0]);
            case ListSignerKind.DSK:
            {
                var pub = s.DeviceIdA is { } id ? dskPublicFor(id) : null;
                return pub is not null && signed.Sigs.Count == 1 && VerifyP256(pub, msg, signed.Sigs[0]);
            }
            default:
            {
                if (s.DeviceIdA is not { } a || s.DeviceIdB is not { } b || a == b || signed.Sigs.Count != 2) return false;
                var pa = dskPublicFor(a);
                var pb = dskPublicFor(b);
                return pa is not null && pb is not null && VerifyP256(pa, msg, signed.Sigs[0]) && VerifyP256(pb, msg, signed.Sigs[1]);
            }
        }
    }

    public static bool VerifyUskCert(DeviceList l) =>
        VerifyEd25519(l.MikPublic, DeviceListHashing.UskCertMessage(l.AccountId, l.UskPublic), l.UskCertSig);

    /// <summary>The device's DSK chains to the list's MIK directly or via endorsers active at issuedAt.</summary>
    public static bool VerifyDskCertChain(DeviceList l, Guid deviceId)
    {
        var byId = l.Devices.ToDictionary(d => d.DeviceId);
        var seen = new HashSet<Guid>();
        byId.TryGetValue(deviceId, out var cur);
        while (cur is not null)
        {
            if (!seen.Add(cur.DeviceId)) return false;
            if (!IsValidP256Public(cur.DskPublic)) return false;
            if (cur.DskCert.Kind == DskCertKind.MIK)
            {
                var m = DeviceListHashing.DskCertMessage(l.AccountId, cur.DeviceId, cur.DskPublic, cur.IdentityKey, cur.HwLevel);
                return VerifyEd25519(l.MikPublic, m, cur.DskCert.Sig);
            }
            if (cur.DskCert.EndorserDeviceId is not { } eid || !byId.TryGetValue(eid, out var endorser) ||
                !IsActiveAt(endorser, l.IssuedAt)) return false;
            var em = DeviceListHashing.DskEndorseMessage(l.AccountId, eid, cur.DeviceId, cur.DskPublic, cur.IdentityKey, cur.HwLevel);
            if (!VerifyP256(endorser.DskPublic, em, cur.DskCert.Sig)) return false;
            cur = endorser;
        }
        return false;
    }

    public static bool VerifyAllCerts(DeviceList l) =>
        VerifyUskCert(l) && l.Devices.All(d => VerifyDskCertChain(l, d.DeviceId));
}
