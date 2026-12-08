using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Security;
using NSec.Cryptography;

namespace GdotChat.Tests.Identity;

/// <summary>A test phone: fresh DSK (P-256), identity key (Curve25519) and Signal bundle.</summary>
internal sealed class KitDevice : IDisposable
{
    public Guid Id { get; } = Guid.NewGuid();
    public ECDsa Dsk { get; } = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    public byte[] DskPublic { get; }
    public byte[] IdentityPrivate { get; private set; }
    public byte[] IdentityKey { get; private set; }
    public HwLevel Hw { get; init; } = HwLevel.TEE;
    public int RegistrationId { get; } = RandomNumberGenerator.GetInt32(1, 0x3fff + 1);

    public KitDevice()
    {
        var p = Dsk.ExportParameters(false);
        DskPublic = [0x04, .. p.Q.X!, .. p.Q.Y!];
        (IdentityPrivate, IdentityKey) = SignedPreKeySignature.GenerateIdentityKeyPair();
    }

    /// <summary>A phone with a given Signal identity (the generic test registration reuses its key material).</summary>
    public KitDevice(byte[] identityPrivate, byte[] identityKey, int registrationId) : this()
    {
        IdentityPrivate = identityPrivate;
        IdentityKey = identityKey;
        RegistrationId = registrationId;
    }

    /// <summary>Step 10: a new Signal identity key for the same device (identity-key rotation).</summary>
    public void Rekey() => (IdentityPrivate, IdentityKey) = SignedPreKeySignature.GenerateIdentityKeyPair();

    public byte[] SignP256(byte[] message) =>
        Dsk.SignData(message, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);

    public DeviceBundleDto Bundle(int otks = 3, bool badSpk = false)
    {
        var spkPub = SignedPreKeySignature.GeneratePublicKeyDjb();
        var sig = SignedPreKeySignature.Sign(IdentityPrivate, spkPub);
        if (badSpk) sig[0] ^= 0xff;
        return new DeviceBundleDto(
            Id,
            RegistrationId,
            new SignedPreKeyDto(1, Convert.ToBase64String(spkPub), Convert.ToBase64String(sig)),
            Enumerable.Range(1, otks)
                .Select(i => new OneTimePreKeyDto(i, Convert.ToBase64String(SignedPreKeySignature.GeneratePublicKeyDjb())))
                .ToList());
    }

    public void Dispose() => Dsk.Dispose();
}

/// <summary>
/// Builds real signed device lists for API tests (fresh MIK/USK per account, real clock), the C#
/// twin of <c>vectorKit</c> in lib/test/identity-vectors.ts.
/// </summary>
internal sealed class KitAccount : IDisposable
{
    private static readonly SignatureAlgorithm Ed = SignatureAlgorithm.Ed25519;
    private static Key NewKey() => Key.Create(Ed, new KeyCreationParameters { ExportPolicy = KeyExportPolicies.AllowPlaintextExport });

    public Guid AccountId { get; } = Guid.NewGuid();
    public Key Mik { get; } = NewKey();

    public KitAccount() { }

    /// <summary>An impostor for an existing account id (a different MIK — e.g. a wrong recovery code).</summary>
    public KitAccount(Guid accountId) => AccountId = accountId;
    public Key Usk { get; private set; } = NewKey();
    public static Key NewEdKey() => NewKey();
    public void RotateUsk(Key k) => Usk = k;
    public byte[] MikPublic => Mik.PublicKey.Export(KeyBlobFormat.RawPublicKey);
    public byte[] UskPublic => Usk.PublicKey.Export(KeyBlobFormat.RawPublicKey);

    /// <summary>Newest list this account produced (what the server should hold after acceptance).</summary>
    public SignedDeviceList? Current { get; private set; }
    public List<KitDevice> Phones { get; } = [];
    private long _lastIssued;

    public KitDevice NewPhone(HwLevel hw = HwLevel.TEE)
    {
        var d = new KitDevice { Hw = hw };
        Phones.Add(d);
        return d;
    }

    /// <summary>Strictly increasing issuedAt close to the real clock (passes the ±5 min freshness check).</summary>
    public long NextIssuedAt()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        _lastIssued = Math.Max(now, _lastIssued + 1);
        return _lastIssued;
    }

    public byte[] SignEd(Key key, byte[] msg) => Ed.Sign(key, msg);

    public DskCert MikCert(KitDevice d, Key? mik = null) =>
        new(DskCertKind.MIK, null, Ed.Sign(mik ?? Mik, DeviceListHashing.DskCertMessage(AccountId, d.Id, d.DskPublic, d.IdentityKey, d.Hw)));

    public DskCert Endorse(KitDevice endorser, KitDevice d) =>
        new(DskCertKind.ENDORSED, endorser.Id, endorser.SignP256(
            DeviceListHashing.DskEndorseMessage(AccountId, endorser.Id, d.Id, d.DskPublic, d.IdentityKey, d.Hw)));

    public DeviceListEntry Entry(KitDevice d, DskCert cert, long addedIn, bool pending = false, long? activatesAt = null) =>
        new(d.Id, d.IdentityKey, d.DskPublic, cert, d.Hw,
            pending ? DeviceListDeviceState.PENDING : DeviceListDeviceState.ACTIVE,
            addedIn, activatesAt, [1, 2, 3]);

    public DeviceList Body(
        long version,
        IReadOnlyList<DeviceListEntry> devices,
        IReadOnlyList<RemovedDevice>? removed = null,
        byte[]? prevHash = null,
        long? issuedAt = null,
        byte[]? uskCertSig = null)
    {
        var prev = prevHash ?? (Current is null ? new byte[32] : DeviceListHashing.ListHash(Current.Body));
        return new DeviceList(
            AccountId, version, prev, issuedAt ?? NextIssuedAt(), MikPublic, UskPublic,
            uskCertSig ?? Ed.Sign(Mik, DeviceListHashing.UskCertMessage(AccountId, UskPublic)),
            devices, removed ?? []);
    }

    public SignedDeviceList SignMik(DeviceList list, Key? signingKey = null)
    {
        var body = DeviceListCodec.Encode(list);
        var sig = Ed.Sign(signingKey ?? Mik, DeviceListHashing.ListSigMessage(body));
        return DeviceListCodec.DecodeSigned(DeviceListCodec.EncodeSigned(body, ListSigner.Mik(), [sig]));
    }

    public SignedDeviceList SignDsk(DeviceList list, KitDevice by)
    {
        var body = DeviceListCodec.Encode(list);
        var sig = by.SignP256(DeviceListHashing.ListSigMessage(body));
        return DeviceListCodec.DecodeSigned(DeviceListCodec.EncodeSigned(body, ListSigner.Dsk(by.Id), [sig]));
    }

    public SignedDeviceList SignDsk2(DeviceList list, KitDevice a, KitDevice b)
    {
        var body = DeviceListCodec.Encode(list);
        var (lo, hi) = DeviceListCodec.GuidToBytes(a.Id).AsSpan().SequenceCompareTo(DeviceListCodec.GuidToBytes(b.Id)) < 0 ? (a, b) : (b, a);
        var msg = DeviceListHashing.ListSigMessage(body);
        return DeviceListCodec.DecodeSigned(DeviceListCodec.EncodeSigned(body, ListSigner.Dsk2(lo.Id, hi.Id), [lo.SignP256(msg), hi.SignP256(msg)]));
    }

    public static string B64(SignedDeviceList s) => Convert.ToBase64String(DeviceListCodec.EncodeSigned(s.Body, s.Signer, s.Sigs));

    /// <summary>Mark a list as accepted by the server (so the next one chains to it).</summary>
    public void Accept(SignedDeviceList s) => Current = s;

    /// <summary>Genesis: one MIK-certified ACTIVE phone, MIK-signed.</summary>
    public (SignedDeviceList List, KitDevice Phone) Genesis()
    {
        var phone = NewPhone();
        return (SignMik(Body(1, [Entry(phone, MikCert(phone), 1)])), phone);
    }

    public CreateAccountRequest CreateRequest(SignedDeviceList v1, KitDevice phone, string? username = null) =>
        new(username ?? $"mik{Guid.NewGuid():N}"[..20], B64(v1), phone.Bundle());

    /// <summary>Devices carried unchanged from the current list.</summary>
    public List<DeviceListEntry> Carried(params Guid[] except) =>
        Current!.List.Devices.Where(d => !except.Contains(d.DeviceId)).ToList();

    public void Dispose()
    {
        Mik.Dispose();
        Usk.Dispose();
        foreach (var p in Phones) p.Dispose();
    }
}
