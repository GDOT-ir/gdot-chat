using System.Net;
using GdotChat.Infrastructure.Federation;
using Xunit;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-79 Option B: strict public-unicast allowlist tests across IANA IPv4/IPv6 special-purpose
/// registries, embedded IPv4 tunneling prefixes, ORCHID/documentation ranges, AllowPrivateAddresses,
/// and DNS-rebinding protection.
/// </summary>
public sealed class SsrfGuardSec79Tests
{
    [Theory]
    [InlineData("0.0.0.0", true)]
    [InlineData("0.1.2.3", true)]
    [InlineData("10.0.0.1", true)]
    [InlineData("10.255.255.254", true)]
    [InlineData("100.64.0.1", true)]
    [InlineData("100.127.255.254", true)]
    [InlineData("127.0.0.1", true)]
    [InlineData("127.255.255.254", true)]
    [InlineData("169.254.169.254", true)]
    [InlineData("172.16.0.1", true)]
    [InlineData("172.31.255.254", true)]
    [InlineData("192.0.0.1", true)]
    [InlineData("192.0.2.1", true)]
    [InlineData("192.88.99.1", true)]
    [InlineData("192.168.1.1", true)]
    [InlineData("198.18.0.1", true)]
    [InlineData("198.19.255.254", true)]
    [InlineData("198.51.100.1", true)]
    [InlineData("203.0.113.1", true)]
    [InlineData("224.0.0.1", true)]
    [InlineData("239.255.255.250", true)]
    [InlineData("240.0.0.1", true)]
    [InlineData("255.255.255.255", true)]
    [InlineData("1.1.1.1", false)]
    [InlineData("8.8.8.8", false)]
    [InlineData("100.63.255.255", false)]
    [InlineData("100.128.0.1", false)]
    [InlineData("172.15.255.255", false)]
    [InlineData("172.32.0.1", false)]
    [InlineData("198.51.101.1", false)]
    [InlineData("203.0.114.1", false)]
    [InlineData("::", true)]
    [InlineData("::1", true)]
    [InlineData("::127.0.0.1", true)]
    [InlineData("::1.1.1.1", true)]
    [InlineData("::ffff:127.0.0.1", true)]
    [InlineData("::ffff:169.254.169.254", true)]
    [InlineData("::ffff:10.0.0.1", true)]
    [InlineData("::ffff:0:127.0.0.1", true)]
    [InlineData("64:ff9b::169.254.169.254", true)]
    [InlineData("64:ff9b::1.1.1.1", true)]
    [InlineData("64:ff9b:1::1", true)]
    [InlineData("100::1", true)]
    [InlineData("2001::1", true)]
    [InlineData("2001:0:4136:e378:8000:63bf:3fff:fdd2", true)]
    [InlineData("2001:2::1", true)]
    [InlineData("2001:10::1", true)]
    [InlineData("2001:20::1", true)]
    [InlineData("2001:30::1", true)]
    [InlineData("2001:db8::1", true)]
    [InlineData("2002:7f00:0001::1", true)]
    [InlineData("2002:a9fe:a9fe::1", true)]
    [InlineData("2002:0101:0101::1", true)]
    [InlineData("3fff::1", true)]
    [InlineData("5f00::1", true)]
    [InlineData("fc00::1", true)]
    [InlineData("fd12:3456::1", true)]
    [InlineData("fe80::1", true)]
    [InlineData("fec0::1", true)]
    [InlineData("ff02::1", true)]
    [InlineData("::ffff:1.1.1.1", false)]
    [InlineData("2001:4860:4860::8888", false)]
    [InlineData("2606:4700:4700::1111", false)]
    [InlineData("2a00:1450:4001:812::200e", false)]
    public void IsPrivateOrRestrictedAddress_StrictAllowlist(string ipText, bool expectedBlocked)
    {
        Assert.Equal(expectedBlocked, SsrfGuard.IsPrivateOrRestrictedAddress(IPAddress.Parse(ipText)));
    }

    [Fact]
    public void TryExtractEmbeddedIpv4_Extracts6to4AndMappedOnly()
    {
        Assert.Equal(IPAddress.Parse("169.254.169.254"), SsrfGuard.TryExtractEmbeddedIpv4(IPAddress.Parse("2002:a9fe:a9fe::1")));
        Assert.Equal(IPAddress.Parse("127.0.0.1"), SsrfGuard.TryExtractEmbeddedIpv4(IPAddress.Parse("::ffff:127.0.0.1")));
        Assert.Null(SsrfGuard.TryExtractEmbeddedIpv4(IPAddress.Parse("2606:4700:4700::1111")));
        Assert.Null(SsrfGuard.TryExtractEmbeddedIpv4(IPAddress.Parse("1.1.1.1")));
    }

    [Fact]
    public async Task ValidateUriAsync_RespectsAllowPrivateAddresses_AndBlocksRestrictedDnsResults()
    {
        var uri = new Uri("https://peer.sec79.example");
        await SsrfGuard.ValidateUriAsync(uri, allowPrivateAddresses: true, (_, _) => Task.FromResult<IPAddress[]>([IPAddress.Loopback]));
        foreach (var bad in new[] { "2002:a9fe:a9fe::1", "2001::1", "203.0.113.5", "::ffff:10.0.0.2", "3fff::1" })
        {
            await Assert.ThrowsAsync<SsrfBlockedException>(() =>
                SsrfGuard.ValidateUriAsync(uri, allowPrivateAddresses: false, (_, _) => Task.FromResult<IPAddress[]>([IPAddress.Parse(bad)])));
        }
        await Assert.ThrowsAsync<SsrfBlockedException>(() =>
            SsrfGuard.ValidateUriAsync(uri, allowPrivateAddresses: false,
                (_, _) => Task.FromResult<IPAddress[]>([IPAddress.Parse("1.1.1.1"), IPAddress.Parse("198.51.100.9")])));
    }

    [Fact]
    public async Task CreateConnectCallback_ResolvesOnce_AndBlocksRebindToRestrictedAddress()
    {
        var dnsCalls = 0;
        using var handler = new SocketsHttpHandler
        {
            ConnectCallback = SsrfGuard.CreateConnectCallback(
                () => false,
                null,
                (_, _) =>
                {
                    dnsCalls++;
                    return Task.FromResult<IPAddress[]>([dnsCalls == 1 ? IPAddress.Parse("2001:db8::1") : IPAddress.Parse("1.1.1.1")]);
                }),
        };
        using var http = new HttpClient(handler);
        var ex = await Assert.ThrowsAsync<HttpRequestException>(() => http.GetAsync("http://rebind.sec79.example/"));
        Assert.IsType<SsrfBlockedException>(ex.InnerException);
        Assert.Equal(1, dnsCalls);
    }
}
