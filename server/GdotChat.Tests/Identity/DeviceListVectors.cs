using System.Text.Json;
using GdotChat.Application.Identity;

namespace GdotChat.Tests.Identity;

/// <summary>Loads test-vectors/identity/device-list-v2.json (copied next to the test assembly).</summary>
internal static class DeviceListVectors
{
    private static readonly Lazy<JsonDocument> Doc = new(() =>
    {
        var path = Path.Combine(AppContext.BaseDirectory, "test-vectors", "identity", "device-list-v2.json");
        return JsonDocument.Parse(File.ReadAllText(path));
    });

    public static JsonElement Root => Doc.Value.RootElement;

    public static byte[] Hex(string s) => Convert.FromHexString(s);

    public static byte[] Hex(JsonElement e) => Convert.FromHexString(e.GetString()!);

    public static string ToHex(byte[] b) => Convert.ToHexString(b).ToLowerInvariant();

    public static JsonElement Device(string label) => Root.GetProperty("keys").GetProperty("devices").GetProperty(label);

    public static byte[] PinnedMik => Hex(Root.GetProperty("keys").GetProperty("mik").GetProperty("public"));

    /// <summary>All DSK publics from the vectors, by device id.</summary>
    public static Dictionary<Guid, byte[]> AllDsk() =>
        Root.GetProperty("keys").GetProperty("devices").EnumerateObject()
            .ToDictionary(p => Guid.Parse(p.Value.GetProperty("deviceId").GetString()!), p => Hex(p.Value.GetProperty("dskPublic")));

    /// <summary>Software P-256 signer for tests (the server itself never signs lists).</summary>
    public static byte[] SignP256(byte[] privateKey, byte[] message, byte[] publicKey)
    {
        using var ec = System.Security.Cryptography.ECDsa.Create(new System.Security.Cryptography.ECParameters
        {
            Curve = System.Security.Cryptography.ECCurve.NamedCurves.nistP256,
            D = privateKey,
            Q = new System.Security.Cryptography.ECPoint { X = publicKey[1..33], Y = publicKey[33..65] },
        });
        return ec.SignData(message, System.Security.Cryptography.HashAlgorithmName.SHA256,
            System.Security.Cryptography.DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
    }

    /// <summary>Compare a decoded list with its JSON form from the vectors.</summary>
    public static void AssertListEquals(JsonElement j, DeviceList l, string ctx)
    {
        Assert.True(Guid.Parse(j.GetProperty("accountId").GetString()!) == l.AccountId, ctx);
        Assert.Equal(j.GetProperty("version").GetInt64(), l.Version);
        Assert.Equal(j.GetProperty("prevHash").GetString(), ToHex(l.PrevHash));
        Assert.Equal(j.GetProperty("issuedAt").GetInt64(), l.IssuedAt);
        Assert.Equal(j.GetProperty("mikPublic").GetString(), ToHex(l.MikPublic));
        Assert.Equal(j.GetProperty("uskPublic").GetString(), ToHex(l.UskPublic));
        Assert.Equal(j.GetProperty("uskCertSig").GetString(), ToHex(l.UskCertSig));
        var pj = j.GetProperty("policy");
        Assert.Equal(pj.GetProperty("pendingWindowHours").GetInt32(), l.Policy.PendingWindowHours);
        Assert.Equal(pj.GetProperty("addMode").GetString(), l.Policy.AddMode.ToString().ToLowerInvariant());
        Assert.Equal(pj.GetProperty("removeByDevices").GetString(), l.Policy.RemoveByDevices.ToString().ToLowerInvariant());
        var devs = j.GetProperty("devices").EnumerateArray().ToList();
        Assert.Equal(devs.Count, l.Devices.Count);
        for (var i = 0; i < devs.Count; i++)
        {
            var jd = devs[i];
            var d = l.Devices[i];
            Assert.Equal(jd.GetProperty("deviceId").GetString(), d.DeviceId.ToString());
            Assert.Equal(jd.GetProperty("identityKey").GetString(), ToHex(d.IdentityKey));
            Assert.Equal(jd.GetProperty("dskPublic").GetString(), ToHex(d.DskPublic));
            var c = jd.GetProperty("dskCert");
            Assert.Equal(c.GetProperty("kind").GetString(), d.DskCert.Kind.ToString());
            Assert.Equal(c.GetProperty("sig").GetString(), ToHex(d.DskCert.Sig));
            if (d.DskCert.Kind == DskCertKind.ENDORSED)
                Assert.Equal(c.GetProperty("endorserDeviceId").GetString(), d.DskCert.EndorserDeviceId.ToString());
            Assert.Equal(jd.GetProperty("hwLevel").GetString(), d.HwLevel.ToString());
            Assert.Equal(jd.GetProperty("state").GetString(), d.State.ToString());
            Assert.Equal(jd.GetProperty("addedInVersion").GetInt64(), d.AddedInVersion);
            var at = jd.GetProperty("activatesAt");
            Assert.Equal(at.ValueKind == JsonValueKind.Null ? null : at.GetInt64(), d.ActivatesAt);
            Assert.Equal(jd.GetProperty("encName").GetString(), ToHex(d.EncName));
        }
        var rem = j.GetProperty("removed").EnumerateArray().ToList();
        Assert.Equal(rem.Count, l.Removed.Count);
        for (var i = 0; i < rem.Count; i++)
        {
            Assert.Equal(rem[i].GetProperty("deviceId").GetString(), l.Removed[i].DeviceId.ToString());
            Assert.Equal(rem[i].GetProperty("reason").GetString(), l.Removed[i].Reason.ToString());
        }
    }

    /// <summary>Build the C# model from the JSON form (to test the encoder independently of the decoder).</summary>
    public static DeviceListPolicy PolicyFromJson(JsonElement p) => new(
        p.GetProperty("pendingWindowHours").GetInt32(),
        Enum.Parse<AddMode>(p.GetProperty("addMode").GetString()!, ignoreCase: true),
        Enum.Parse<RemoveByDevices>(p.GetProperty("removeByDevices").GetString()!, ignoreCase: true));

    public static DeviceList ListFromJson(JsonElement j) => new DeviceList(
        Guid.Parse(j.GetProperty("accountId").GetString()!),
        j.GetProperty("version").GetInt64(),
        Hex(j.GetProperty("prevHash")),
        j.GetProperty("issuedAt").GetInt64(),
        Hex(j.GetProperty("mikPublic")),
        Hex(j.GetProperty("uskPublic")),
        Hex(j.GetProperty("uskCertSig")),
        j.GetProperty("devices").EnumerateArray().Select(d =>
        {
            var c = d.GetProperty("dskCert");
            var kind = Enum.Parse<DskCertKind>(c.GetProperty("kind").GetString()!);
            Guid? endorser = kind == DskCertKind.ENDORSED ? Guid.Parse(c.GetProperty("endorserDeviceId").GetString()!) : null;
            var at = d.GetProperty("activatesAt");
            return new DeviceListEntry(
                Guid.Parse(d.GetProperty("deviceId").GetString()!),
                Hex(d.GetProperty("identityKey")),
                Hex(d.GetProperty("dskPublic")),
                new DskCert(kind, endorser, Hex(c.GetProperty("sig"))),
                Enum.Parse<HwLevel>(d.GetProperty("hwLevel").GetString()!),
                Enum.Parse<DeviceListDeviceState>(d.GetProperty("state").GetString()!),
                d.GetProperty("addedInVersion").GetInt64(),
                at.ValueKind == JsonValueKind.Null ? null : at.GetInt64(),
                Hex(d.GetProperty("encName")));
        }).ToList(),
        j.GetProperty("removed").EnumerateArray().Select(r => new RemovedDevice(
            Guid.Parse(r.GetProperty("deviceId").GetString()!),
            Enum.Parse<RemovalReason>(r.GetProperty("reason").GetString()!))).ToList())
    {
        Policy = PolicyFromJson(j.GetProperty("policy")),
    };

    public static ListSigner SignerFromJson(JsonElement s) => s.GetProperty("kind").GetString() switch
    {
        "MIK" => ListSigner.Mik(),
        "DSK" => ListSigner.Dsk(Guid.Parse(s.GetProperty("deviceId").GetString()!)),
        _ => ListSigner.Dsk2(Guid.Parse(s.GetProperty("deviceIdA").GetString()!), Guid.Parse(s.GetProperty("deviceIdB").GetString()!)),
    };
}
