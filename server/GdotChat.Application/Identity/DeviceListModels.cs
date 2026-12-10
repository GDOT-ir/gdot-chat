namespace GdotChat.Application.Identity;

/// <summary>
/// Device list v1 (Phase 1 identity design). Mirrors <c>lib/identity/types.ts</c>; the byte
/// format is in <see cref="DeviceListCodec"/> and locked by
/// <c>test-vectors/identity/device-list-v2.json</c>. Wire codes are fixed forever.
/// </summary>
public enum HwLevel : byte { SE = 1, STRONGBOX = 2, TEE = 3, SOFTWARE = 4 }

public enum DeviceListDeviceState : byte { PENDING = 1, ACTIVE = 2 }

public enum RemovalReason : byte { VETO = 1, REVOKE = 2 }

public enum ListSignerKind : byte { MIK = 1, DSK = 2, DSK2 = 3 }

public enum DskCertKind : byte { MIK = 1, ENDORSED = 2 }

/// <summary>Phase 2 round 9 approval policy (list format 2); mirrors <c>DevicePolicy</c> in types.ts.</summary>
public enum AddMode : byte { Pending = 1, Cosign = 2 }

public enum RemoveByDevices : byte { Off = 1, Cosign = 2 }

public sealed record DeviceListPolicy(int PendingWindowHours, AddMode AddMode, RemoveByDevices RemoveByDevices)
{
    public const int MinPendingWindowHours = 24;
    public const int MaxPendingWindowHours = 168;
    public static readonly DeviceListPolicy Default = new(48, AddMode.Pending, RemoveByDevices.Off);
    public long PendingWindowMs => PendingWindowHours * 3600L * 1000L;
}

public sealed record DskCert(DskCertKind Kind, Guid? EndorserDeviceId, byte[] Sig);

public sealed record DeviceListEntry(
    Guid DeviceId,
    byte[] IdentityKey,
    byte[] DskPublic,
    DskCert DskCert,
    HwLevel HwLevel,
    DeviceListDeviceState State,
    long AddedInVersion,
    long? ActivatesAt,
    byte[] EncName);

public sealed record RemovedDevice(Guid DeviceId, RemovalReason Reason);

public sealed record DeviceList(
    Guid AccountId,
    long Version,
    byte[] PrevHash,
    long IssuedAt,
    byte[] MikPublic,
    byte[] UskPublic,
    byte[] UskCertSig,
    IReadOnlyList<DeviceListEntry> Devices,
    IReadOnlyList<RemovedDevice> Removed)
{
    /// <summary>Round 9 policy; the default (48 h, pending adds, no removal by devices) unless set.</summary>
    public DeviceListPolicy Policy { get; init; } = DeviceListPolicy.Default;
}

public sealed record ListSigner(ListSignerKind Kind, Guid? DeviceIdA = null, Guid? DeviceIdB = null)
{
    public static ListSigner Mik() => new(ListSignerKind.MIK);
    public static ListSigner Dsk(Guid deviceId) => new(ListSignerKind.DSK, deviceId);
    public static ListSigner Dsk2(Guid a, Guid b) => new(ListSignerKind.DSK2, a, b);
}

public sealed record SignedDeviceList(byte[] Body, DeviceList List, ListSigner Signer, IReadOnlyList<byte[]> Sigs);

/// <summary>Stable codes, identical to <c>DeviceListErrorCode</c> in TS.</summary>
public static class DeviceListErrorCodes
{
    public const string Truncated = "TRUNCATED";
    public const string TrailingBytes = "TRAILING_BYTES";
    public const string UnknownFormatVersion = "UNKNOWN_FORMAT_VERSION";
    public const string BadLength = "BAD_LENGTH";
    public const string TooMany = "TOO_MANY";
    public const string BadEnum = "BAD_ENUM";
    public const string BadFlag = "BAD_FLAG";
    public const string NotCanonicalOrder = "NOT_CANONICAL_ORDER";
    public const string DuplicateId = "DUPLICATE_ID";
    public const string BadKeyPrefix = "BAD_KEY_PREFIX";
    public const string BadValue = "BAD_VALUE";
}

public sealed class DeviceListFormatException(string code, string detail)
    : Exception($"{code}: {detail}")
{
    public string Code { get; } = code;
}
