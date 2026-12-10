using System.Text.Json;
using GdotChat.Application.Identity;

namespace GdotChat.Tests.Identity;

/// <summary>
/// Transition rules: every case of test-vectors/identity/device-list-transitions-v2.json (the
/// same file vitest runs) must give the same verdict here, so client and server agree.
/// </summary>
public class DeviceListValidatorTests
{
    private static readonly Lazy<JsonDocument> Doc = new(() => JsonDocument.Parse(File.ReadAllText(
        Path.Combine(AppContext.BaseDirectory, "test-vectors", "identity", "device-list-transitions-v2.json"))));

    public static IEnumerable<object[]> Cases() =>
        Doc.Value.RootElement.GetProperty("cases").EnumerateArray().Select(c => new object[] { c.GetProperty("name").GetString()! });

    private static JsonElement Case(string name) =>
        Doc.Value.RootElement.GetProperty("cases").EnumerateArray().Single(c => c.GetProperty("name").GetString() == name);

    [Theory]
    [MemberData(nameof(Cases))]
    public void Vector(string name)
    {
        var c = Case(name);
        var prevHex = c.GetProperty("prevSignedHex");
        var prev = prevHex.ValueKind == JsonValueKind.Null ? null : DeviceListCodec.DecodeSigned(DeviceListVectors.Hex(prevHex));
        var next = DeviceListCodec.DecodeSigned(DeviceListVectors.Hex(c.GetProperty("nextSignedHex")));
        var r = DeviceListValidator.Validate(prev, next);
        Assert.Equal(c.GetProperty("expect").GetString(), r.Ok ? "OK" : r.Code);
    }

    [Fact]
    public void Every_error_code_is_covered_by_a_vector_and_the_window_matches()
    {
        var root = Doc.Value.RootElement;
        Assert.Equal(DeviceListValidator.PendingWindowMs, root.GetProperty("pendingWindowMs").GetInt64());
        var seen = root.GetProperty("cases").EnumerateArray().Select(c => c.GetProperty("expect").GetString()).ToHashSet();
        var codes = typeof(TransitionErrorCodes).GetFields().Select(f => (string)f.GetValue(null)!).ToList();
        Assert.Equal(25, codes.Count);
        foreach (var code in codes) Assert.Contains(code, seen);
    }
}
