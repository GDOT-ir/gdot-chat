using GdotChat.Application.Identity;
using static GdotChat.Tests.Identity.DeviceListVectors;

namespace GdotChat.Tests.Identity;

/// <summary>
/// E2E-level check of the format on the server side: walk the TS-generated history the way the
/// server's device-list service will (pinned MIK from v1, version+1, prevHash link, signer keys
/// only from devices active in the previous version, valid certificates) and catch tampering.
/// Mirrors lib/identity/device-list-chain.e2e.test.ts.
/// </summary>
public sealed class DeviceListChainE2ETests
{
    private static List<byte[]> Chain() =>
        Root.GetProperty("chain").EnumerateArray().Select(s => Hex(s.GetProperty("signedHex"))).ToList();

    private static (bool Ok, int At, string Why) Walk(IReadOnlyList<byte[]> history)
    {
        SignedDeviceList? prev = null;
        byte[]? pinned = null;
        for (var i = 0; i < history.Count; i++)
        {
            var cur = DeviceListCodec.DecodeSigned(history[i]);
            var l = cur.List;
            if (!DeviceListSignatures.VerifyAllCerts(l)) return (false, i, "certs");
            if (prev is null)
            {
                if (l.Version != 1 || cur.Signer.Kind != ListSignerKind.MIK) return (false, i, "genesis");
                pinned = l.MikPublic;
                if (!DeviceListSignatures.VerifyListSignatures(cur, pinned, _ => null)) return (false, i, "sig");
            }
            else
            {
                var p = prev.List;
                if (l.AccountId != p.AccountId) return (false, i, "account");
                if (l.Version != p.Version + 1) return (false, i, "version");
                if (!l.PrevHash.AsSpan().SequenceEqual(DeviceListHashing.ListHash(prev.Body))) return (false, i, "prevHash");
                if (!l.MikPublic.AsSpan().SequenceEqual(pinned)) return (false, i, "mik-changed");
                if (l.IssuedAt < p.IssuedAt) return (false, i, "time");
                var active = p.Devices.Where(d => DeviceListSignatures.IsActiveAt(d, l.IssuedAt)).ToDictionary(d => d.DeviceId, d => d.DskPublic);
                if (!DeviceListSignatures.VerifyListSignatures(cur, pinned, id => active.GetValueOrDefault(id))) return (false, i, "sig");
            }
            prev = cur;
        }
        return (true, -1, "");
    }

    [Fact]
    public void Honest_History_Verifies_End_To_End() => Assert.True(Walk(Chain()).Ok);

    [Fact]
    public void Skipped_Version_Is_Detected()
    {
        var c = Chain();
        Assert.Equal((false, 1, "version"), Walk([c[0], c[2]]));
    }

    [Fact]
    public void Forged_Version_Signed_By_Unknown_Device_Is_Rejected()
    {
        var c = Chain();
        var real = DeviceListCodec.DecodeSigned(c[1]);
        var e = Device("E");
        var sig = SignP256(Hex(e.GetProperty("dskPrivate")), DeviceListHashing.ListSigMessage(real.Body), Hex(e.GetProperty("dskPublic")));
        var forged = DeviceListCodec.EncodeSigned(real.Body, real.Signer, [sig]);
        Assert.Equal((false, 1, "sig"), Walk([c[0], forged]));
    }

    [Fact]
    public void Fork_Of_History_Breaks_The_Next_Link()
    {
        var c = Chain();
        var real2 = DeviceListCodec.DecodeSigned(c[1]);
        var body = DeviceListCodec.Encode(real2.List with { IssuedAt = real2.List.IssuedAt + 1 });
        var a = Device("A");
        var fork = DeviceListCodec.EncodeSigned(body, real2.Signer,
            [SignP256(Hex(a.GetProperty("dskPrivate")), DeviceListHashing.ListSigMessage(body), Hex(a.GetProperty("dskPublic")))]);
        Assert.True(Walk([c[0], fork]).Ok);
        Assert.Equal((false, 2, "prevHash"), Walk([c[0], fork, c[2]]));
    }

    [Fact]
    public void Vetoed_Device_Cannot_Sign_The_Next_Version()
    {
        var c = Chain();
        var real6 = DeviceListCodec.DecodeSigned(c[5]);
        var d = Device("D");
        var byD = DeviceListCodec.EncodeSigned(real6.Body, ListSigner.Dsk(Guid.Parse(d.GetProperty("deviceId").GetString()!)),
            [SignP256(Hex(d.GetProperty("dskPrivate")), DeviceListHashing.ListSigMessage(real6.Body), Hex(d.GetProperty("dskPublic")))]);
        Assert.Equal((false, 5, "sig"), Walk([.. c.Take(5), byD]));
    }

    [Fact]
    public void Server_Side_Signature_Interop_Fresh_CSharp_Signature_Verifies_Like_TS()
    {
        // A list re-signed by C# (ECDsa, random k, possibly high-S) still verifies — the same
        // rule the TS verifier applies to hardware signatures.
        var c = Chain();
        var real2 = DeviceListCodec.DecodeSigned(c[1]);
        var a = Device("A");
        for (var i = 0; i < 20; i++)
        {
            var sig = SignP256(Hex(a.GetProperty("dskPrivate")), DeviceListHashing.ListSigMessage(real2.Body), Hex(a.GetProperty("dskPublic")));
            Assert.True(Walk([c[0], DeviceListCodec.EncodeSigned(real2.Body, real2.Signer, [sig])]).Ok);
        }
    }
}
