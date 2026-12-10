using System.Buffers.Binary;

namespace GdotChat.Application.Identity;

/// <summary>
/// Canonical, strict codec for device list v1 and its signed envelope — a byte-for-byte mirror
/// of <c>lib/identity/codec.ts</c> (the wire layout is documented there). Fields are checked in
/// the same order as in TS so both produce the same error code for the same input.
/// </summary>
public static class DeviceListCodec
{
    public const byte FormatVersion = 2;
    public const byte SignedFormatVersion = 1;
    public const int MaxDevices = 64;
    public const int MaxRemoved = 64;
    public const int MaxEncName = 256;
    public const int MaxBodyBytes = 65_536;
    public const long MaxSafe = 9_007_199_254_740_991; // 2^53 - 1, JS Number.MAX_SAFE_INTEGER
    public const int IdentityKeyLength = 33;
    public const int DskPublicLength = 65;
    public const int Ed25519PublicLength = 32;
    public const int SigLength = 64;
    public const int HashLength = 32;

    // ---------- helpers ----------

    public static byte[] GuidToBytes(Guid g)
    {
        var b = new byte[16];
        g.TryWriteBytes(b, bigEndian: true, out _);
        return b;
    }

    public static Guid BytesToGuid(ReadOnlySpan<byte> b) => new(b, bigEndian: true);

    private static int Compare(ReadOnlySpan<byte> a, ReadOnlySpan<byte> b) => a.SequenceCompareTo(b);

    private static bool IsAllZero(ReadOnlySpan<byte> b)
    {
        foreach (var x in b) if (x != 0) return false;
        return true;
    }

    private static DeviceListFormatException Err(string code, string detail) => new(code, detail);

    private ref struct Reader
    {
        private readonly ReadOnlySpan<byte> _buf;
        private int _off;

        public Reader(ReadOnlySpan<byte> buf)
        {
            _buf = buf;
            _off = 0;
        }

        public int Remaining => _buf.Length - _off;

        private void Need(int n, string what)
        {
            if (Remaining < n) throw Err(DeviceListErrorCodes.Truncated, $"{what} needs {n} bytes at offset {_off}");
        }

        public byte U8(string what)
        {
            Need(1, what);
            return _buf[_off++];
        }

        public ushort U16(string what)
        {
            Need(2, what);
            var v = BinaryPrimitives.ReadUInt16BigEndian(_buf.Slice(_off, 2));
            _off += 2;
            return v;
        }

        public uint U32(string what)
        {
            Need(4, what);
            var v = BinaryPrimitives.ReadUInt32BigEndian(_buf.Slice(_off, 4));
            _off += 4;
            return v;
        }

        public long U64(string what)
        {
            Need(8, what);
            var v = BinaryPrimitives.ReadUInt64BigEndian(_buf.Slice(_off, 8));
            _off += 8;
            if (v > (ulong)MaxSafe) throw Err(DeviceListErrorCodes.BadValue, $"{what} exceeds 2^53-1");
            return (long)v;
        }

        public long I64NonNegative(string what)
        {
            Need(8, what);
            var v = BinaryPrimitives.ReadInt64BigEndian(_buf.Slice(_off, 8));
            _off += 8;
            if (v < 0 || v > MaxSafe) throw Err(DeviceListErrorCodes.BadValue, $"{what} out of range");
            return v;
        }

        public byte[] Bytes(int n, string what)
        {
            Need(n, what);
            var o = _buf.Slice(_off, n).ToArray();
            _off += n;
            return o;
        }

        public void End()
        {
            if (Remaining != 0) throw Err(DeviceListErrorCodes.TrailingBytes, $"{Remaining} unexpected bytes");
        }
    }

    private static void CheckOrder(byte[]? prev, byte[] cur, string what)
    {
        if (prev is null) return;
        var c = Compare(prev, cur);
        if (c == 0) throw Err(DeviceListErrorCodes.DuplicateId, $"{what} repeated");
        if (c > 0) throw Err(DeviceListErrorCodes.NotCanonicalOrder, $"{what} not ascending");
    }

    private static T EnumOf<T>(byte code, string what) where T : struct, Enum
    {
        if (!Enum.IsDefined(typeof(T), code)) throw Err(DeviceListErrorCodes.BadEnum, $"{what} = {code}");
        return (T)Enum.ToObject(typeof(T), code);
    }

    // ---------- body ----------

    public static DeviceList Decode(ReadOnlySpan<byte> body)
    {
        if (body.Length > MaxBodyBytes) throw Err(DeviceListErrorCodes.BadLength, $"body is {body.Length} bytes");
        var r = new Reader(body);
        var format = r.U8("formatVersion");
        if (format != FormatVersion)
            throw Err(DeviceListErrorCodes.UnknownFormatVersion, $"device list format {format}");
        var accountId = BytesToGuid(r.Bytes(16, "accountId"));
        var version = r.U64("version");
        if (version < 1) throw Err(DeviceListErrorCodes.BadValue, "version must be >= 1");
        var prevHash = r.Bytes(HashLength, "prevHash");
        if (version == 1 && !IsAllZero(prevHash))
            throw Err(DeviceListErrorCodes.BadValue, "version 1 must have a zero prevHash");
        if (version > 1 && IsAllZero(prevHash))
            throw Err(DeviceListErrorCodes.BadValue, "version > 1 needs prevHash");
        var issuedAt = r.I64NonNegative("issuedAt");
        var mik = r.Bytes(Ed25519PublicLength, "mikPublic");
        var usk = r.Bytes(Ed25519PublicLength, "uskPublic");
        var uskSig = r.Bytes(SigLength, "uskCertSig");
        var windowHours = r.U16("pendingWindowHours");
        if (windowHours < DeviceListPolicy.MinPendingWindowHours || windowHours > DeviceListPolicy.MaxPendingWindowHours)
            throw Err(DeviceListErrorCodes.BadValue, $"pendingWindowHours {windowHours} outside {DeviceListPolicy.MinPendingWindowHours}..{DeviceListPolicy.MaxPendingWindowHours}");
        var addMode = EnumOf<AddMode>(r.U8("addMode"), "addMode");
        var removeBy = EnumOf<RemoveByDevices>(r.U8("removeByDevices"), "removeByDevices");

        var deviceCount = r.U16("deviceCount");
        if (deviceCount == 0) throw Err(DeviceListErrorCodes.BadValue, "a list needs at least one device");
        if (deviceCount > MaxDevices) throw Err(DeviceListErrorCodes.TooMany, $"{deviceCount} devices");

        var devices = new List<DeviceListEntry>(deviceCount);
        var ids = new List<byte[]>(deviceCount);
        byte[]? prevId = null;
        for (var i = 0; i < deviceCount; i++)
        {
            var idBytes = r.Bytes(16, "deviceId");
            CheckOrder(prevId, idBytes, "deviceId");
            prevId = idBytes;
            ids.Add(idBytes);

            var ik = r.Bytes(IdentityKeyLength, "identityKey");
            if (ik[0] != 0x05) throw Err(DeviceListErrorCodes.BadKeyPrefix, "identityKey");
            var dsk = r.Bytes(DskPublicLength, "dskPublic");
            if (dsk[0] != 0x04) throw Err(DeviceListErrorCodes.BadKeyPrefix, "dskPublic");

            var certKind = r.U8("dskCertKind");
            DskCert cert;
            if (certKind == (byte)DskCertKind.MIK)
            {
                cert = new DskCert(DskCertKind.MIK, null, r.Bytes(SigLength, "dskCertSig"));
            }
            else if (certKind == (byte)DskCertKind.ENDORSED)
            {
                var endorser = r.Bytes(16, "endorserDeviceId");
                if (Compare(endorser, idBytes) == 0)
                    throw Err(DeviceListErrorCodes.BadValue, "a device cannot endorse itself");
                cert = new DskCert(DskCertKind.ENDORSED, BytesToGuid(endorser), r.Bytes(SigLength, "dskCertSig"));
            }
            else
            {
                throw Err(DeviceListErrorCodes.BadEnum, $"dskCertKind = {certKind}");
            }

            var hw = EnumOf<HwLevel>(r.U8("hwLevel"), "hwLevel");
            var state = EnumOf<DeviceListDeviceState>(r.U8("state"), "state");
            var added = r.U64("addedInVersion");
            if (added < 1 || added > version)
                throw Err(DeviceListErrorCodes.BadValue, "addedInVersion must be in 1..version");
            var flag = r.U8("hasActivatesAt");
            if (flag > 1) throw Err(DeviceListErrorCodes.BadFlag, $"hasActivatesAt = {flag}");
            long? activatesAt = flag == 1 ? r.I64NonNegative("activatesAt") : null;
            if (state == DeviceListDeviceState.PENDING && activatesAt is null)
                throw Err(DeviceListErrorCodes.BadValue, "a PENDING device needs activatesAt");
            var nameLen = r.U16("encNameLen");
            if (nameLen > MaxEncName) throw Err(DeviceListErrorCodes.BadLength, $"encName is {nameLen} bytes");
            var name = r.Bytes(nameLen, "encName");

            devices.Add(new DeviceListEntry(BytesToGuid(idBytes), ik, dsk, cert, hw, state, added, activatesAt, name));
        }

        var removedCount = r.U16("removedCount");
        if (removedCount > MaxRemoved) throw Err(DeviceListErrorCodes.TooMany, $"{removedCount} removed");
        var removed = new List<RemovedDevice>(removedCount);
        prevId = null;
        for (var i = 0; i < removedCount; i++)
        {
            var idBytes = r.Bytes(16, "removed.deviceId");
            CheckOrder(prevId, idBytes, "removed.deviceId");
            prevId = idBytes;
            if (ids.Any(d => Compare(d, idBytes) == 0))
                throw Err(DeviceListErrorCodes.DuplicateId, "a removed device is still listed");
            var reason = EnumOf<RemovalReason>(r.U8("removed.reason"), "removed.reason");
            removed.Add(new RemovedDevice(BytesToGuid(idBytes), reason));
        }
        r.End();

        return new DeviceList(accountId, version, prevHash, issuedAt, mik, usk, uskSig, devices, removed) { Policy = new DeviceListPolicy(windowHours, addMode, removeBy) };
    }

    private sealed class Writer
    {
        private readonly MemoryStream _ms = new();

        public Writer U8(byte v) { _ms.WriteByte(v); return this; }
        public Writer U16(int v) { Span<byte> b = stackalloc byte[2]; BinaryPrimitives.WriteUInt16BigEndian(b, (ushort)v); _ms.Write(b); return this; }
        public Writer U32(int v) { Span<byte> b = stackalloc byte[4]; BinaryPrimitives.WriteUInt32BigEndian(b, (uint)v); _ms.Write(b); return this; }
        public Writer U64(long v) { Span<byte> b = stackalloc byte[8]; BinaryPrimitives.WriteUInt64BigEndian(b, (ulong)v); _ms.Write(b); return this; }
        public Writer I64(long v) { Span<byte> b = stackalloc byte[8]; BinaryPrimitives.WriteInt64BigEndian(b, v); _ms.Write(b); return this; }
        public Writer Bytes(ReadOnlySpan<byte> b) { _ms.Write(b); return this; }
        public byte[] Finish() => _ms.ToArray();
    }

    private static byte[] Fixed(byte[] b, int len, string what) =>
        b.Length == len ? b : throw Err(DeviceListErrorCodes.BadLength, $"{what} must be {len} bytes");

    private static long Safe(long v, string what) =>
        v is >= 0 and <= MaxSafe ? v : throw Err(DeviceListErrorCodes.BadValue, $"{what} must be a safe non-negative integer");

    /// <summary>Canonical encoding: sorts by id, writes, then re-decodes strictly.</summary>
    public static byte[] Encode(DeviceList list)
    {
        var devices = list.Devices.OrderBy(d => GuidToBytes(d.DeviceId), ByteArrayComparer.Instance).ToList();
        var removed = list.Removed.OrderBy(d => GuidToBytes(d.DeviceId), ByteArrayComparer.Instance).ToList();
        var w = new Writer()
            .U8(FormatVersion)
            .Bytes(GuidToBytes(list.AccountId))
            .U64(Safe(list.Version, "version"))
            .Bytes(Fixed(list.PrevHash, HashLength, "prevHash"))
            .I64(Safe(list.IssuedAt, "issuedAt"))
            .Bytes(Fixed(list.MikPublic, Ed25519PublicLength, "mikPublic"))
            .Bytes(Fixed(list.UskPublic, Ed25519PublicLength, "uskPublic"))
            .Bytes(Fixed(list.UskCertSig, SigLength, "uskCertSig"))
            .U16(list.Policy.PendingWindowHours)
            .U8((byte)list.Policy.AddMode)
            .U8((byte)list.Policy.RemoveByDevices);
        if (devices.Count > ushort.MaxValue) throw Err(DeviceListErrorCodes.TooMany, "devices");
        w.U16(devices.Count);
        foreach (var d in devices)
        {
            w.Bytes(GuidToBytes(d.DeviceId))
                .Bytes(Fixed(d.IdentityKey, IdentityKeyLength, "identityKey"))
                .Bytes(Fixed(d.DskPublic, DskPublicLength, "dskPublic"))
                .U8((byte)d.DskCert.Kind);
            if (d.DskCert.Kind == DskCertKind.ENDORSED)
                w.Bytes(GuidToBytes(d.DskCert.EndorserDeviceId ?? throw Err(DeviceListErrorCodes.BadValue, "endorser missing")));
            w.Bytes(Fixed(d.DskCert.Sig, SigLength, "dskCertSig"))
                .U8((byte)d.HwLevel)
                .U8((byte)d.State)
                .U64(Safe(d.AddedInVersion, "addedInVersion"));
            if (d.ActivatesAt is { } at) w.U8(1).I64(Safe(at, "activatesAt"));
            else w.U8(0);
            if (d.EncName.Length > ushort.MaxValue) throw Err(DeviceListErrorCodes.BadLength, "encName");
            w.U16(d.EncName.Length).Bytes(d.EncName);
        }
        if (removed.Count > ushort.MaxValue) throw Err(DeviceListErrorCodes.TooMany, "removed");
        w.U16(removed.Count);
        foreach (var r in removed) w.Bytes(GuidToBytes(r.DeviceId)).U8((byte)r.Reason);
        var body = w.Finish();
        Decode(body);
        return body;
    }

    // ---------- signed envelope ----------

    public static SignedDeviceList DecodeSigned(ReadOnlySpan<byte> bytes)
    {
        var r = new Reader(bytes);
        var format = r.U8("signed.formatVersion");
        if (format != SignedFormatVersion)
            throw Err(DeviceListErrorCodes.UnknownFormatVersion, $"signed format {format}");
        var kind = EnumOf<ListSignerKind>(r.U8("signerKind"), "signerKind");
        ListSigner signer;
        switch (kind)
        {
            case ListSignerKind.MIK:
                signer = ListSigner.Mik();
                break;
            case ListSignerKind.DSK:
                signer = ListSigner.Dsk(BytesToGuid(r.Bytes(16, "signer.deviceId")));
                break;
            default:
                var a = r.Bytes(16, "signer.deviceIdA");
                var b = r.Bytes(16, "signer.deviceIdB");
                CheckOrder(a, b, "DSK2 signer");
                signer = ListSigner.Dsk2(BytesToGuid(a), BytesToGuid(b));
                break;
        }
        var bodyLen = r.U32("bodyLen");
        if (bodyLen < 1 || bodyLen > MaxBodyBytes) throw Err(DeviceListErrorCodes.BadLength, $"bodyLen {bodyLen}");
        var body = r.Bytes((int)bodyLen, "body");
        var list = Decode(body);
        var sigs = new List<byte[]> { r.Bytes(SigLength, "signature") };
        if (kind == ListSignerKind.DSK2) sigs.Add(r.Bytes(SigLength, "signatureB"));
        r.End();
        return new SignedDeviceList(body, list, signer, sigs);
    }

    public static byte[] EncodeSigned(byte[] body, ListSigner signer, IReadOnlyList<byte[]> sigs)
    {
        if (body.Length < 1 || body.Length > MaxBodyBytes) throw Err(DeviceListErrorCodes.BadLength, $"body is {body.Length} bytes");
        var expected = signer.Kind == ListSignerKind.DSK2 ? 2 : 1;
        if (sigs.Count != expected) throw Err(DeviceListErrorCodes.BadLength, $"{signer.Kind} needs {expected} signature(s)");
        var w = new Writer().U8(SignedFormatVersion).U8((byte)signer.Kind);
        if (signer.Kind == ListSignerKind.DSK)
            w.Bytes(GuidToBytes(signer.DeviceIdA ?? throw Err(DeviceListErrorCodes.BadValue, "signer missing")));
        if (signer.Kind == ListSignerKind.DSK2)
        {
            var a = GuidToBytes(signer.DeviceIdA ?? throw Err(DeviceListErrorCodes.BadValue, "signer A missing"));
            var b = GuidToBytes(signer.DeviceIdB ?? throw Err(DeviceListErrorCodes.BadValue, "signer B missing"));
            CheckOrder(a, b, "DSK2 signer");
            w.Bytes(a).Bytes(b);
        }
        w.U32(body.Length).Bytes(body);
        foreach (var s in sigs) w.Bytes(Fixed(s, SigLength, "signature"));
        var o = w.Finish();
        DecodeSigned(o);
        return o;
    }

    private sealed class ByteArrayComparer : IComparer<byte[]>
    {
        public static readonly ByteArrayComparer Instance = new();
        public int Compare(byte[]? x, byte[]? y) => x.AsSpan().SequenceCompareTo(y.AsSpan());
    }
}
