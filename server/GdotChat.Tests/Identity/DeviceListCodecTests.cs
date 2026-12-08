using System.Security.Cryptography;
using GdotChat.Application.Identity;
using static GdotChat.Tests.Identity.DeviceListVectors;

namespace GdotChat.Tests.Identity;

/// <summary>
/// Phase 1 step 1: the C# codec agrees byte-for-byte with the TS codec on the shared vectors
/// (test-vectors/identity/device-list-v1.json) — encodings, hashes, signature verdicts and error
/// codes — plus fuzz and limit tests on fresh random fixtures.
/// </summary>
public sealed class DeviceListCodecTests
{
    [Fact]
    public void Vectors_Domains_And_Limits_Match_The_CSharp_Constants()
    {
        var d = Root.GetProperty("domains");
        Assert.Equal(DeviceListHashing.DomainListHash, d.GetProperty("listHash").GetString());
        Assert.Equal(DeviceListHashing.DomainListSig, d.GetProperty("listSig").GetString());
        Assert.Equal(DeviceListHashing.DomainUskCert, d.GetProperty("uskCert").GetString());
        Assert.Equal(DeviceListHashing.DomainDskCert, d.GetProperty("dskCert").GetString());
        Assert.Equal(DeviceListHashing.DomainDskEndorse, d.GetProperty("dskEndorse").GetString());
        var l = Root.GetProperty("limits");
        Assert.Equal(DeviceListCodec.MaxDevices, l.GetProperty("maxDevices").GetInt32());
        Assert.Equal(DeviceListCodec.MaxRemoved, l.GetProperty("maxRemoved").GetInt32());
        Assert.Equal(DeviceListCodec.MaxEncName, l.GetProperty("maxEncName").GetInt32());
        Assert.Equal(DeviceListCodec.MaxBodyBytes, l.GetProperty("maxBodyBytes").GetInt32());
    }

    [Fact]
    public void Chain_Decodes_ReEncodes_And_Hashes_Exactly_Like_TypeScript()
    {
        var chain = Root.GetProperty("chain").EnumerateArray().ToList();
        Assert.True(chain.Count >= 6);
        foreach (var step in chain)
        {
            var name = step.GetProperty("name").GetString()!;
            var body = Hex(step.GetProperty("bodyHex"));
            var list = DeviceListCodec.Decode(body);
            AssertListEquals(step.GetProperty("list"), list, name);
            Assert.Equal(step.GetProperty("bodyHex").GetString(), ToHex(DeviceListCodec.Encode(ListFromJson(step.GetProperty("list")))));
            Assert.Equal(step.GetProperty("listHash").GetString(), ToHex(DeviceListHashing.ListHash(body)));

            var signedBytes = Hex(step.GetProperty("signedHex"));
            var signed = DeviceListCodec.DecodeSigned(signedBytes);
            Assert.Equal(body, signed.Body);
            Assert.Equal(SignerFromJson(step.GetProperty("signer")), signed.Signer);
            Assert.Equal(signedBytes, DeviceListCodec.EncodeSigned(signed.Body, signed.Signer, signed.Sigs));
        }
    }

    [Fact]
    public void Chain_Signatures_And_Certificates_Verify()
    {
        var dsk = AllDsk();
        foreach (var step in Root.GetProperty("chain").EnumerateArray())
        {
            var name = step.GetProperty("name").GetString();
            var signed = DeviceListCodec.DecodeSigned(Hex(step.GetProperty("signedHex")));
            Assert.True(DeviceListSignatures.VerifyListSignatures(signed, PinnedMik, id => dsk.GetValueOrDefault(id)), name);
            Assert.True(DeviceListSignatures.VerifyUskCert(signed.List), name);
            foreach (var d in signed.List.Devices)
                Assert.True(DeviceListSignatures.VerifyDskCertChain(signed.List, d.DeviceId), $"{name}/{d.DeviceId}");
        }
    }

    [Fact]
    public void Bad_Signatures_Are_Rejected()
    {
        var cases = Root.GetProperty("badSignatures").EnumerateArray().ToList();
        Assert.NotEmpty(cases);
        foreach (var c in cases)
        {
            var signed = DeviceListCodec.DecodeSigned(Hex(c.GetProperty("signedHex")));
            var keys = c.GetProperty("dsk").EnumerateObject().ToDictionary(p => Guid.Parse(p.Name), p => Hex(p.Value));
            Assert.False(
                DeviceListSignatures.VerifyListSignatures(signed, Hex(c.GetProperty("pinnedMik")), id => keys.GetValueOrDefault(id)),
                c.GetProperty("name").GetString());
        }
    }

    [Fact]
    public void Certificate_Cases_Give_The_Expected_Verdicts()
    {
        foreach (var c in Root.GetProperty("certCases").EnumerateArray())
        {
            var name = c.GetProperty("name").GetString();
            var list = DeviceListCodec.Decode(Hex(c.GetProperty("bodyHex")));
            Assert.True(c.GetProperty("uskCertValid").GetBoolean() == DeviceListSignatures.VerifyUskCert(list), name);
            foreach (var d in c.GetProperty("devices").EnumerateObject())
                Assert.True(d.Value.GetBoolean() == DeviceListSignatures.VerifyDskCertChain(list, Guid.Parse(d.Name)), $"{name}/{d.Name}");
        }
    }

    [Fact]
    public void Malformed_Inputs_Fail_With_The_Shared_Error_Code()
    {
        var cases = Root.GetProperty("malformed").EnumerateArray().ToList();
        Assert.True(cases.Count > 20);
        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString();
            var bytes = Hex(c.GetProperty("hex"));
            var ex = Assert.Throws<DeviceListFormatException>(() =>
            {
                if (c.GetProperty("kind").GetString() == "body") DeviceListCodec.Decode(bytes);
                else DeviceListCodec.DecodeSigned(bytes);
            });
            Assert.True(c.GetProperty("error").GetString() == ex.Code, $"{name}: expected {c.GetProperty("error").GetString()}, got {ex.Code}");
        }
    }

    // ---------- fresh fixtures (no vectors) ----------

    private static byte[] Rand(int n) => RandomNumberGenerator.GetBytes(n);

    private static byte[] FreshDsk()
    {
        using var ec = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var q = ec.ExportParameters(false).Q;
        return [0x04, .. q.X!, .. q.Y!];
    }

    private static DeviceListEntry FreshDevice(DeviceListDeviceState state = DeviceListDeviceState.ACTIVE, long added = 1) =>
        new(Guid.NewGuid(), [0x05, .. Rand(32)], FreshDsk(), new DskCert(DskCertKind.MIK, null, Rand(64)),
            HwLevel.TEE, state, added, state == DeviceListDeviceState.PENDING ? 1_800_000_000_000 : null, Rand(Random.Shared.Next(0, 40)));

    private static DeviceList FreshList(long version, IReadOnlyList<DeviceListEntry> devices, IReadOnlyList<RemovedDevice>? removed = null) =>
        new(Guid.NewGuid(), version, version == 1 ? new byte[32] : Rand(32), DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            Rand(32), Rand(32), Rand(64), devices, removed ?? []);

    private static string? CodeOf(Action a)
    {
        try { a(); return null; }
        catch (DeviceListFormatException e) { return e.Code; }
    }

    [Fact]
    public void Fresh_List_RoundTrips_And_Encoding_Is_Order_Independent()
    {
        var devs = Enumerable.Range(0, 6).Select(i => FreshDevice(i % 2 == 0 ? DeviceListDeviceState.ACTIVE : DeviceListDeviceState.PENDING, 1 + i % 3)).ToList();
        var removed = Enumerable.Range(0, 3).Select(_ => new RemovedDevice(Guid.NewGuid(), RemovalReason.VETO)).ToList();
        var l = FreshList(3, devs, removed);
        var a = DeviceListCodec.Encode(l);
        var b = DeviceListCodec.Encode(l with { Devices = devs.AsEnumerable().Reverse().ToList(), Removed = removed.AsEnumerable().Reverse().ToList() });
        Assert.Equal(a, b);
        var d = DeviceListCodec.Decode(a);
        Assert.Equal(a, DeviceListCodec.Encode(d));
        Assert.Equal(6, d.Devices.Count);
        Assert.Equal(l.AccountId, d.AccountId);
    }

    [Fact]
    public void Encoder_Refuses_What_The_Decoder_Refuses()
    {
        var dev = FreshDevice();
        Assert.Equal("BAD_VALUE", CodeOf(() => DeviceListCodec.Encode(FreshList(1, []))));
        Assert.Equal("BAD_VALUE", CodeOf(() => DeviceListCodec.Encode(FreshList(1, [dev]) with { Version = 0 })));
        Assert.Equal("BAD_VALUE", CodeOf(() => DeviceListCodec.Encode(FreshList(1, [dev]) with { Version = 1L << 53 })));
        Assert.Equal("BAD_VALUE", CodeOf(() => DeviceListCodec.Encode(FreshList(1, [dev]) with { IssuedAt = -1 })));
        Assert.Equal("BAD_LENGTH", CodeOf(() => DeviceListCodec.Encode(FreshList(1, [dev]) with { MikPublic = Rand(31) })));
        Assert.Equal("BAD_LENGTH", CodeOf(() => DeviceListCodec.Encode(FreshList(1, [dev with { EncName = Rand(257) }]))));
        Assert.Equal("BAD_VALUE", CodeOf(() => DeviceListCodec.Encode(FreshList(1, [dev with { State = DeviceListDeviceState.PENDING, ActivatesAt = null }]))));
        Assert.Equal("DUPLICATE_ID", CodeOf(() => DeviceListCodec.Encode(FreshList(1, [dev, dev]))));
        Assert.Equal("DUPLICATE_ID", CodeOf(() => DeviceListCodec.Encode(FreshList(1, [dev], [new RemovedDevice(dev.DeviceId, RemovalReason.REVOKE)]))));
        Assert.Equal("TOO_MANY", CodeOf(() => DeviceListCodec.Encode(FreshList(1, Enumerable.Range(0, 65).Select(_ => FreshDevice()).ToList()))));
    }

    [Fact]
    public void Limits_Are_Accepted_Exactly_And_Oversize_Body_Is_Rejected()
    {
        var devs = Enumerable.Range(0, 64).Select(_ => FreshDevice() with { EncName = Rand(256) }).ToList();
        var removed = Enumerable.Range(0, 64).Select(_ => new RemovedDevice(Guid.NewGuid(), RemovalReason.REVOKE)).ToList();
        var body = DeviceListCodec.Encode(FreshList(9, devs, removed));
        Assert.True(body.Length <= DeviceListCodec.MaxBodyBytes);
        Assert.Equal(64, DeviceListCodec.Decode(body).Devices.Count);

        var big = new byte[DeviceListCodec.MaxBodyBytes + 1];
        big[0] = 1;
        Assert.Equal("BAD_LENGTH", CodeOf(() => DeviceListCodec.Decode(big)));
    }

    [Fact]
    public void Fuzz_Truncations_And_Mutations_Only_Throw_FormatExceptions()
    {
        var devs = new List<DeviceListEntry>
        {
            FreshDevice(DeviceListDeviceState.PENDING, 4),
            FreshDevice() with { DskCert = new DskCert(DskCertKind.ENDORSED, Guid.NewGuid(), Rand(64)) },
        };
        var body = DeviceListCodec.Encode(FreshList(4, devs, [new RemovedDevice(Guid.NewGuid(), RemovalReason.VETO)]));
        var signed = DeviceListCodec.EncodeSigned(body, ListSigner.Mik(), [Rand(64)]);
        for (var n = 0; n < body.Length; n++) Assert.Equal("TRUNCATED", CodeOf(() => DeviceListCodec.Decode(body[..n])));
        for (var n = 0; n < signed.Length; n++) Assert.NotNull(CodeOf(() => DeviceListCodec.DecodeSigned(signed[..n])));
        for (var i = 0; i < 3000; i++)
        {
            var m = (i % 2 == 1 ? body : signed).ToArray();
            for (var f = 0; f <= i % 3; f++) m[Random.Shared.Next(m.Length)] = (byte)Random.Shared.Next(256);
            try
            {
                if (i % 2 == 1)
                {
                    var d = DeviceListCodec.Decode(m);
                    Assert.Equal(m, DeviceListCodec.Encode(d)); // whatever decodes is canonical
                }
                else DeviceListCodec.DecodeSigned(m);
            }
            catch (DeviceListFormatException)
            {
                // expected for most mutations
            }
        }
    }

    [Fact]
    public void Guid_Bytes_Are_RFC4122_String_Order_Not_DotNet_Mixed_Endian()
    {
        var g = Guid.Parse("00112233-4455-6677-8899-aabbccddeeff");
        Assert.Equal("00112233445566778899aabbccddeeff", ToHex(DeviceListCodec.GuidToBytes(g)));
        Assert.Equal(g, DeviceListCodec.BytesToGuid(DeviceListCodec.GuidToBytes(g)));
    }

    [Fact]
    public void P256_Verification_Accepts_Fresh_Signatures_And_Rejects_Off_Curve_Keys()
    {
        using var ec = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var p = ec.ExportParameters(false);
        byte[] pub = [0x04, .. p.Q.X!, .. p.Q.Y!];
        var msg = Rand(100);
        var sig = ec.SignData(msg, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        Assert.True(DeviceListSignatures.VerifyP256(pub, msg, sig));
        msg[0] ^= 1;
        Assert.False(DeviceListSignatures.VerifyP256(pub, msg, sig));
        byte[] offCurve = [0x04, .. Enumerable.Repeat((byte)0x11, 64)];
        Assert.False(DeviceListSignatures.IsValidP256Public(offCurve));
        Assert.False(DeviceListSignatures.VerifyP256(offCurve, msg, sig));
    }
}
