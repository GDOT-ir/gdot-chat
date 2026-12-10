namespace GdotChat.Application.Identity;

/// <summary>Stable codes, identical to <c>TransitionErrorCode</c> in lib/identity/transition.ts.</summary>
public static class TransitionErrorCodes
{
    public const string GenesisInvalid = "GENESIS_INVALID";
    public const string AccountMismatch = "ACCOUNT_MISMATCH";
    public const string VersionNotNext = "VERSION_NOT_NEXT";
    public const string PrevHashMismatch = "PREV_HASH_MISMATCH";
    public const string IssuedAtNotIncreasing = "ISSUED_AT_NOT_INCREASING";
    public const string MikChanged = "MIK_CHANGED";
    public const string SignerNotActive = "SIGNER_NOT_ACTIVE";
    public const string BadSignature = "BAD_SIGNATURE";
    public const string UskChangeNeedsMik = "USK_CHANGE_NEEDS_MIK";
    public const string RemovedSetMismatch = "REMOVED_SET_MISMATCH";
    public const string VetoNotPending = "VETO_NOT_PENDING";
    public const string DskCannotRevoke = "DSK_CANNOT_REVOKE";
    public const string DeviceImmutableChanged = "DEVICE_IMMUTABLE_CHANGED";
    public const string EndorserRemovedNotRecertified = "ENDORSER_REMOVED_NOT_RECERTIFIED";
    public const string CertChangeNeedsMik = "CERT_CHANGE_NEEDS_MIK";
    public const string IllegalStateChange = "ILLEGAL_STATE_CHANGE";
    public const string EarlyActivationNeedsMikOrTwoDevices = "EARLY_ACTIVATION_NEEDS_MIK_OR_TWO_DEVICES";
    public const string BadAddedInVersion = "BAD_ADDED_IN_VERSION";
    public const string InstantAddNeedsMikOrTwoDevices = "INSTANT_ADD_NEEDS_MIK_OR_TWO_DEVICES";
    public const string BadPendingWindow = "BAD_PENDING_WINDOW";
    public const string BadCert = "BAD_CERT";
    public const string UskRotationNamesNotResealed = "USK_ROTATION_NAMES_NOT_RESEALED";
    public const string PolicyWeakenNeedsMik = "POLICY_WEAKEN_NEEDS_MIK";
    public const string PendingAddForbiddenByPolicy = "PENDING_ADD_FORBIDDEN_BY_POLICY";
    public const string RemovalRemovesSigner = "REMOVAL_REMOVES_SIGNER";
}

public sealed record TransitionResult(bool Ok, string? Code, string? Detail)
{
    public static readonly TransitionResult Success = new(true, null, null);
    public static TransitionResult Fail(string code, string detail) => new(false, code, detail);
}

/// <summary>
/// Device-list transition rules (Phase 1 §1) — line-for-line mirror of
/// <c>lib/identity/transition.ts</c>: same rules, same order, same codes, locked by
/// <c>test-vectors/identity/device-list-transitions-v2.json</c>. Pure: clock freshness of
/// <c>issuedAt</c> is checked by <see cref="DeviceListService"/>.
/// </summary>
public static class DeviceListValidator
{
    /// <summary>Default pending window (48 h); since round 9 the window is the previous list's policy.</summary>
    public const long PendingWindowMs = 48L * 3600 * 1000;

    /// <summary>Round 9: how a policy change compares with the old policy (mirror of classifyPolicyChange).</summary>
    public static (bool Changed, bool Weakens) ClassifyPolicyChange(DeviceListPolicy from, DeviceListPolicy to)
    {
        var weakens = to.PendingWindowHours < from.PendingWindowHours ||
                      (from.AddMode == AddMode.Cosign && to.AddMode == AddMode.Pending) ||
                      (from.RemoveByDevices == RemoveByDevices.Off && to.RemoveByDevices == RemoveByDevices.Cosign);
        var changed = to != from;
        return (changed, weakens);
    }

    private static bool Eq(byte[] a, byte[] b) => a.AsSpan().SequenceEqual(b);

    private static bool CertEqual(DskCert a, DskCert b) =>
        a.Kind == b.Kind && Eq(a.Sig, b.Sig) && (a.Kind == DskCertKind.MIK || a.EndorserDeviceId == b.EndorserDeviceId);

    public static TransitionResult ValidateGenesis(SignedDeviceList next)
    {
        var n = next.List;
        if (n.Version != 1) return TransitionResult.Fail(TransitionErrorCodes.GenesisInvalid, "first version must be 1");
        if (next.Signer.Kind != ListSignerKind.MIK) return TransitionResult.Fail(TransitionErrorCodes.GenesisInvalid, "first version must be MIK-signed");
        if (n.Removed.Count > 0) return TransitionResult.Fail(TransitionErrorCodes.GenesisInvalid, "first version removes nothing");
        if (n.Policy != DeviceListPolicy.Default) return TransitionResult.Fail(TransitionErrorCodes.GenesisInvalid, "first version carries the default policy");
        foreach (var d in n.Devices)
        {
            if (d.State != DeviceListDeviceState.ACTIVE || d.ActivatesAt is not null || d.AddedInVersion != 1 || d.DskCert.Kind != DskCertKind.MIK)
                return TransitionResult.Fail(TransitionErrorCodes.GenesisInvalid, $"device {d.DeviceId} must be ACTIVE, MIK-certified, added in v1");
        }
        if (!DeviceListSignatures.VerifyListSignatures(next, n.MikPublic, _ => null))
            return TransitionResult.Fail(TransitionErrorCodes.BadSignature, "MIK signature");
        if (!DeviceListSignatures.VerifyAllCerts(n)) return TransitionResult.Fail(TransitionErrorCodes.BadCert, "USK or DSK certificate");
        return TransitionResult.Success;
    }

    public static TransitionResult Validate(SignedDeviceList? prev, SignedDeviceList next)
    {
        if (prev is null) return ValidateGenesis(next);
        var p = prev.List;
        var n = next.List;
        var signer = next.Signer;
        var t = n.IssuedAt;

        if (n.AccountId != p.AccountId) return TransitionResult.Fail(TransitionErrorCodes.AccountMismatch, "accountId differs");
        if (n.Version != p.Version + 1) return TransitionResult.Fail(TransitionErrorCodes.VersionNotNext, $"expected version {p.Version + 1}");
        if (!Eq(n.PrevHash, DeviceListHashing.ListHash(prev.Body))) return TransitionResult.Fail(TransitionErrorCodes.PrevHashMismatch, "prevHash != listHash(prev)");
        if (n.IssuedAt <= p.IssuedAt) return TransitionResult.Fail(TransitionErrorCodes.IssuedAtNotIncreasing, "issuedAt must grow");
        if (!Eq(n.MikPublic, p.MikPublic)) return TransitionResult.Fail(TransitionErrorCodes.MikChanged, "the MIK cannot change");

        var prevById = p.Devices.ToDictionary(d => d.DeviceId);
        DeviceListEntry? ActiveInPrev(Guid id) =>
            prevById.TryGetValue(id, out var d) && DeviceListSignatures.IsActiveAt(d, t) ? d : null;

        var signerIds = signer.Kind switch
        {
            ListSignerKind.DSK => new[] { signer.DeviceIdA!.Value },
            ListSignerKind.DSK2 => new[] { signer.DeviceIdA!.Value, signer.DeviceIdB!.Value },
            _ => Array.Empty<Guid>(),
        };
        foreach (var id in signerIds)
        {
            if (ActiveInPrev(id) is null)
                return TransitionResult.Fail(TransitionErrorCodes.SignerNotActive, $"signer {id} is not ACTIVE in the previous version");
        }
        if (!DeviceListSignatures.VerifyListSignatures(next, p.MikPublic, id => ActiveInPrev(id)?.DskPublic))
            return TransitionResult.Fail(TransitionErrorCodes.BadSignature, "list signature");
        var byMik = signer.Kind == ListSignerKind.MIK;
        var strong = byMik || signer.Kind == ListSignerKind.DSK2;

        if ((!Eq(n.UskPublic, p.UskPublic) || !Eq(n.UskCertSig, p.UskCertSig)) && !byMik)
            return TransitionResult.Fail(TransitionErrorCodes.UskChangeNeedsMik, "only the MIK may rotate the USK");

        // Phase 2 round 8: a new USK must come with every carried-over device name re-sealed
        // under the new seed (or cleared); names copied byte-for-byte from the old version are refused.
        if (!Eq(n.UskPublic, p.UskPublic))
        {
            foreach (var d in n.Devices)
            {
                if (prevById.TryGetValue(d.DeviceId, out var old) && old.EncName.Length > 0 && d.EncName.Length > 0 && Eq(d.EncName, old.EncName))
                    return TransitionResult.Fail(TransitionErrorCodes.UskRotationNamesNotResealed, $"device {d.DeviceId} name is still sealed under the old USK");
            }
        }

        // Round 9: weakening the approval policy is the recovery code's call; stricter takes any device.
        // Everything else in this version is judged under the PREVIOUS policy.
        if (ClassifyPolicyChange(p.Policy, n.Policy).Weakens && !byMik)
            return TransitionResult.Fail(TransitionErrorCodes.PolicyWeakenNeedsMik, "weakening the approval policy needs the recovery code");
        var windowMs = p.Policy.PendingWindowMs;

        var nextIds = n.Devices.Select(d => d.DeviceId).ToHashSet();
        var vanished = p.Devices.Where(d => !nextIds.Contains(d.DeviceId)).Select(d => d.DeviceId).ToList();
        var removedIds = n.Removed.Select(r => r.DeviceId).ToHashSet();
        if (vanished.Count != removedIds.Count || vanished.Any(id => !removedIds.Contains(id)))
            return TransitionResult.Fail(TransitionErrorCodes.RemovedSetMismatch, "removed list must name exactly the devices that left");
        foreach (var r in n.Removed)
        {
            var d = prevById[r.DeviceId];
            if (r.Reason == RemovalReason.VETO)
            {
                if (DeviceListSignatures.IsActiveAt(d, t))
                    return TransitionResult.Fail(TransitionErrorCodes.VetoNotPending, $"device {r.DeviceId} is already active; revoke it with the MIK");
            }
            else if (!byMik && !(signer.Kind == ListSignerKind.DSK && signer.DeviceIdA == r.DeviceId))
            {
                // Step 11: a device may always remove itself (signed logout); anything else needs the MIK —
                // or, when the policy says so (round 9), two OTHER active devices signing together.
                if (!(signer.Kind == ListSignerKind.DSK2 && p.Policy.RemoveByDevices == RemoveByDevices.Cosign))
                    return TransitionResult.Fail(TransitionErrorCodes.DskCannotRevoke, $"only the MIK may revoke device {r.DeviceId}");
                if (signerIds.Contains(r.DeviceId))
                    return TransitionResult.Fail(TransitionErrorCodes.RemovalRemovesSigner, $"device {r.DeviceId} cannot take part in its own removal");
            }
        }

        foreach (var d in n.Devices)
        {
            if (!prevById.TryGetValue(d.DeviceId, out var old)) continue;
            // Step 10: the MIK may re-key a device's Signal identity key, only with a fresh MIK certificate.
            var rekeyed = !Eq(d.IdentityKey, old.IdentityKey);
            if ((rekeyed && (!byMik || CertEqual(d.DskCert, old.DskCert))) || !Eq(d.DskPublic, old.DskPublic) || d.HwLevel != old.HwLevel ||
                d.AddedInVersion != old.AddedInVersion)
                return TransitionResult.Fail(TransitionErrorCodes.DeviceImmutableChanged, $"device {d.DeviceId} keys / level / addedInVersion changed");
            // Decision 2026-12-06: removing an endorser forces MIK re-certification of what it endorsed.
            if (old.DskCert.Kind == DskCertKind.ENDORSED && removedIds.Contains(old.DskCert.EndorserDeviceId!.Value) &&
                CertEqual(d.DskCert, old.DskCert))
                return TransitionResult.Fail(TransitionErrorCodes.EndorserRemovedNotRecertified,
                    $"device {d.DeviceId} was endorsed by a removed device; re-certify it with the MIK");
            if (!CertEqual(d.DskCert, old.DskCert) && !byMik)
                return TransitionResult.Fail(TransitionErrorCodes.CertChangeNeedsMik, $"device {d.DeviceId} certificate changed");
            if (old.State == DeviceListDeviceState.ACTIVE)
            {
                if (d.State != DeviceListDeviceState.ACTIVE)
                    return TransitionResult.Fail(TransitionErrorCodes.IllegalStateChange, $"device {d.DeviceId} cannot go back to PENDING");
                if (d.ActivatesAt != old.ActivatesAt)
                    return TransitionResult.Fail(TransitionErrorCodes.DeviceImmutableChanged, $"device {d.DeviceId} activatesAt changed");
            }
            else
            {
                if (d.ActivatesAt != old.ActivatesAt)
                    return TransitionResult.Fail(TransitionErrorCodes.IllegalStateChange, $"device {d.DeviceId} pending window changed");
                if (d.State == DeviceListDeviceState.ACTIVE && !DeviceListSignatures.IsActiveAt(old, t) && !strong)
                    return TransitionResult.Fail(TransitionErrorCodes.EarlyActivationNeedsMikOrTwoDevices,
                        $"device {d.DeviceId} activated before its window ended");
            }
        }

        foreach (var d in n.Devices)
        {
            if (prevById.ContainsKey(d.DeviceId)) continue;
            if (d.AddedInVersion != n.Version)
                return TransitionResult.Fail(TransitionErrorCodes.BadAddedInVersion, $"device {d.DeviceId} must say addedInVersion {n.Version}");
            if (d.State == DeviceListDeviceState.ACTIVE)
            {
                if (!strong) return TransitionResult.Fail(TransitionErrorCodes.InstantAddNeedsMikOrTwoDevices, $"device {d.DeviceId} added ACTIVE");
                if (d.ActivatesAt is not null)
                    return TransitionResult.Fail(TransitionErrorCodes.BadPendingWindow, $"instantly added device {d.DeviceId} has no window");
            }
            else if (p.Policy.AddMode == AddMode.Cosign)
            {
                return TransitionResult.Fail(TransitionErrorCodes.PendingAddForbiddenByPolicy,
                    $"device {d.DeviceId}: this account only adds devices with two devices or the recovery code");
            }
            else if (d.ActivatesAt != t + windowMs)
            {
                return TransitionResult.Fail(TransitionErrorCodes.BadPendingWindow,
                    $"device {d.DeviceId} must activate exactly {p.Policy.PendingWindowHours} h after issuedAt");
            }
        }

        if (!DeviceListSignatures.VerifyAllCerts(n)) return TransitionResult.Fail(TransitionErrorCodes.BadCert, "USK or DSK certificate");
        return TransitionResult.Success;
    }
}
