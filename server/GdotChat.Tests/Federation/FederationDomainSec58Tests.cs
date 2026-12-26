using System.Reflection;
using System.Text.RegularExpressions;
using GdotChat.Application.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

public sealed class FederationDomainSec58Tests
{
    [Theory]
    [InlineData("xn--bcher-kva.example", "xn--bcher-kva.example")]
    [InlineData("XN--NXASMM1C.COM:8443", "xn--nxasmm1c.com:8443")]
    [InlineData("localhost", "localhost")]
    [InlineData("localhost:5000", "localhost:5000")]
    [InlineData("127.0.0.1:5000", "127.0.0.1:5000")]
    [InlineData("192.168.1.10:8080", "192.168.1.10:8080")]
    [InlineData("peer.example.com.", "peer.example.com")]
    [InlineData("peer.example.com:008443", "peer.example.com:8443")]
    [InlineData("a", "a")]
    public void TryNormalize_AcceptsValidAsciiPunycodeAndIntranetHosts(string input, string expected)
    {
        Assert.True(FederationDomain.TryNormalize(input, out var normalized), $"Expected valid: {input}");
        Assert.Equal(expected, normalized);
    }

    [Fact]
    public void TryNormalize_EnforcesLabelLength63AndTotal253Boundaries()
    {
        var maxLabel = new string('a', 63) + ".example";
        Assert.True(FederationDomain.TryNormalize(maxLabel, out var ok));
        Assert.Equal(maxLabel, ok);

        var tooLongLabel = new string('a', 64) + ".example";
        Assert.False(FederationDomain.TryNormalize(tooLongLabel, out _));

        var maxTotal = $"{new string('a', 63)}.{new string('b', 63)}.{new string('c', 63)}.{new string('d', 61)}";
        Assert.Equal(253, maxTotal.Length);
        Assert.True(FederationDomain.TryNormalize(maxTotal, out var okTotal));
        Assert.Equal(maxTotal, okTotal);

        var overTotal = maxTotal + "x";
        Assert.Equal(254, overTotal.Length);
        Assert.False(FederationDomain.TryNormalize(overTotal, out _));
    }

    [Theory]
    [InlineData("\u212Aelvin.example")]
    [InlineData("\u017Ferver.example")]
    [InlineData("ex\u0430mple.com")]
    [InlineData("evil\u202E.example")]
    [InlineData("-leading.example")]
    [InlineData("trailing-.example")]
    [InlineData("peer.example.com..")]
    [InlineData("peer.example.com:+443")]
    [InlineData("peer.example.com:-1")]
    [InlineData("peer.example.com:0")]
    [InlineData("peer.example.com:65536")]
    [InlineData("peer_one.example")]
    [InlineData("peer!one.example")]
    public void TryNormalize_RejectsUnsafeUnicodePunctuationAndPorts(string input)
    {
        Assert.False(FederationDomain.TryNormalize(input, out var normalized), $"Expected rejection for '{input}' but got '{normalized}'");
    }

    [Fact]
    public void HostnameRegex_UsesNonBacktrackingAndFiniteTimeout()
    {
        var method = typeof(FederationDomain).GetMethod("HostnameRegex", BindingFlags.Static | BindingFlags.NonPublic);
        Assert.NotNull(method);
        var regex = Assert.IsAssignableFrom<Regex>(method!.Invoke(null, null));
        Assert.True(regex.Options.HasFlag(RegexOptions.NonBacktracking));
        Assert.NotEqual(Regex.InfiniteMatchTimeout, regex.MatchTimeout);
        Assert.True(regex.MatchTimeout <= TimeSpan.FromSeconds(1));
    }
}
