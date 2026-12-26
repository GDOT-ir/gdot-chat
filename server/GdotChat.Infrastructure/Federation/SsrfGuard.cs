using System.Net;
using System.Net.Http;
using System.Net.Sockets;

namespace GdotChat.Infrastructure.Federation;

public sealed class SsrfBlockedException : InvalidOperationException
{
    public SsrfBlockedException(string message) : base(message) { }
}

/// <summary>
/// Rejects loopback, RFC1918, link-local (including cloud metadata 169.254.169.254),
/// CGNAT, NAT64, documentation/benchmark, unspecified, and multicast addresses unless
/// <c>allowPrivateAddresses</c> is true. Also enforces optional per-peer <c>AllowedCidrs</c>.
/// <para>
/// SEC-06: <see cref="CreateConnectCallback"/> performs a SINGLE DNS resolution at TCP connect
/// time, validates every returned IP, and connects the socket directly to a validated IP, so a
/// DNS-rebinding peer cannot swap in a private address between "check" and "use".
/// </para>
/// </summary>
public static class SsrfGuard
{
    /// <summary>
    /// SEC-79 Option B: Strict allowlist returning true (blocked) for every address that is NOT
    /// globally reachable public unicast per the IANA IPv4/IPv6 Special-Purpose Address Registries
    /// (RFC 6890 / 8190 / 9637).
    /// <para>
    /// Tunnel/transition handling:
    /// - IPv4-mapped IPv6 (<c>::ffff:0:0/96</c>): unwrapped and validated as IPv4.
    /// - 6to4 (<c>2002::/16</c>, RFC 3056): extracts &amp; checks embedded IPv4 and blocks unconditionally
    ///   (deprecated relay prefix; avoids reflection to non-public relays).
    /// - Teredo (<c>2001::/32</c>, RFC 4380): blocked unconditionally as part of <c>2001::/23</c>
    ///   (embeds both server and obfuscated client IPv4 addresses and has no legitimate use in S2S federation).
    /// - IPv4-compatible (<c>::/96</c>), IPv4-translated (<c>::ffff:0:0:0/96</c>), NAT64 (<c>64:ff9b::/96</c>,
    ///   <c>64:ff9b:1::/48</c>), ORCHID/ORCHIDv2 (<c>2001:10::/28</c>, <c>2001:20::/28</c>), and documentation
    ///   (<c>2001:db8::/32</c>, <c>3fff::/20</c>) are all blocked.
    /// </para>
    /// </summary>
    public static bool IsPrivateOrRestrictedAddress(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6)
            return IsPrivateOrRestrictedAddress(ip.MapToIPv4());

        if (IPAddress.IsLoopback(ip))
            return true;

        if (ip.AddressFamily == AddressFamily.InterNetwork)
            return !IsGlobalPublicUnicastIpv4(ip.GetAddressBytes());

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            if (ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || ip.IsIPv6Multicast || ip.IsIPv6UniqueLocal)
                return true;

            var b = ip.GetAddressBytes();

            // 6to4 (2002::/16, RFC 3056): explicitly check embedded IPv4 and reject unconditionally.
            if (b[0] == 0x20 && b[1] == 0x02)
            {
                _ = IsPrivateOrRestrictedAddress(new IPAddress(new[] { b[2], b[3], b[4], b[5] }));
                return true;
            }

            return !IsGlobalPublicUnicastIpv6(b);
        }

        return true;
    }

    /// <summary>
    /// Extracts the embedded IPv4 address from a 6to4 (<c>2002::/16</c>) or IPv4-mapped (<c>::ffff:0:0/96</c>)
    /// IPv6 address. Returns null for other prefixes.
    /// </summary>
    public static IPAddress? TryExtractEmbeddedIpv4(IPAddress ip)
    {
        if (ip.AddressFamily != AddressFamily.InterNetworkV6)
            return null;
        if (ip.IsIPv4MappedToIPv6)
            return ip.MapToIPv4();
        var b = ip.GetAddressBytes();
        if (b[0] == 0x20 && b[1] == 0x02)
            return new IPAddress(new[] { b[2], b[3], b[4], b[5] });
        return null;
    }

    private static bool IsGlobalPublicUnicastIpv4(byte[] b)
    {
        // Only unicast range 1.0.0.0 - 223.255.255.255 can be globally reachable;
        // excludes 0.0.0.0/8 (this network), 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved + 255.255.255.255).
        if (b[0] == 0 || b[0] >= 224) return false;
        // 10.0.0.0/8 (RFC 1918 private)
        if (b[0] == 10) return false;
        // 100.64.0.0/10 (RFC 6598 CGNAT / shared address space)
        if (b[0] == 100 && b[1] >= 64 && b[1] <= 127) return false;
        // 127.0.0.0/8 (RFC 1122 loopback)
        if (b[0] == 127) return false;
        // 169.254.0.0/16 (RFC 3927 link-local + cloud metadata)
        if (b[0] == 169 && b[1] == 254) return false;
        // 172.16.0.0/12 (RFC 1918 private)
        if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return false;
        // 192.0.0.0/24 (RFC 6890 IETF protocol assignments)
        if (b[0] == 192 && b[1] == 0 && b[2] == 0) return false;
        // 192.0.2.0/24 (RFC 5737 TEST-NET-1 documentation)
        if (b[0] == 192 && b[1] == 0 && b[2] == 2) return false;
        // 192.88.99.0/24 (RFC 7526 deprecated 6to4 relay anycast)
        if (b[0] == 192 && b[1] == 88 && b[2] == 99) return false;
        // 192.168.0.0/16 (RFC 1918 private)
        if (b[0] == 192 && b[1] == 168) return false;
        // 198.18.0.0/15 (RFC 2544 benchmarking)
        if (b[0] == 198 && (b[1] == 18 || b[1] == 19)) return false;
        // 198.51.100.0/24 (RFC 5737 TEST-NET-2 documentation)
        if (b[0] == 198 && b[1] == 51 && b[2] == 100) return false;
        // 203.0.113.0/24 (RFC 5737 TEST-NET-3 documentation)
        if (b[0] == 203 && b[1] == 0 && b[2] == 113) return false;
        return true;
    }

    private static bool IsGlobalPublicUnicastIpv6(byte[] b)
    {
        // Strict allowlist: ONLY IANA Global Unicast 2000::/3 (top 3 bits == 001).
        // Automatically blocks ::/128, ::1/128, ::/96 (IPv4-compatible), ::ffff:0:0:0/96 (IPv4-translated),
        // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64), 100::/64 (discard-only), 5f00::/16 (SRv6),
        // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast), and unassigned.
        if ((b[0] & 0xe0) != 0x20) return false;

        // 2001::/23 (RFC 2928/6890 IETF protocol assignments): covers Teredo 2001::/32 (blocked entirely —
        // embeds server + obfuscated client IPv4 and has no role in S2S federation), benchmarking 2001:2::/48,
        // ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28, and Drone Remote ID 2001:30::/28.
        if (b[0] == 0x20 && b[1] == 0x01 && (b[2] & 0xfe) == 0x00) return false;

        // 2001:db8::/32 (RFC 3849 documentation)
        if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8) return false;

        // 2002::/16 (RFC 3056 6to4)
        if (b[0] == 0x20 && b[1] == 0x02) return false;

        // 3fff::/20 (RFC 9637 documentation)
        if (b[0] == 0x3f && b[1] == 0xff && (b[2] & 0xf0) == 0x00) return false;

        return true;
    }

    /// <summary>Syntax-only checks (no DNS): absolute URI, http/https, no userinfo, non-empty host.</summary>
    public static void ValidateUriSyntax(Uri uri)
    {
        if (!uri.IsAbsoluteUri)
            throw new SsrfBlockedException("Peer BaseUrl must be an absolute URI.");

        if (!string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsrfBlockedException($"Unsupported peer URI scheme '{uri.Scheme}'. Only http/https are permitted.");
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
            throw new SsrfBlockedException("Peer BaseUrl must not contain embedded credentials.");

        if (string.IsNullOrWhiteSpace(uri.DnsSafeHost))
            throw new SsrfBlockedException("Peer BaseUrl host is empty.");
    }

    public static Task ValidateUriAsync(
        Uri uri,
        bool allowPrivateAddresses,
        Func<string, CancellationToken, Task<IPAddress[]>>? dnsResolver = null,
        CancellationToken ct = default)
        => ValidateUriAsync(uri, allowPrivateAddresses, allowedCidrs: null, dnsResolver, ct);

    public static async Task ValidateUriAsync(
        Uri uri,
        bool allowPrivateAddresses,
        IReadOnlyList<string>? allowedCidrs,
        Func<string, CancellationToken, Task<IPAddress[]>>? dnsResolver = null,
        CancellationToken ct = default)
    {
        ValidateUriSyntax(uri);

        // Preserve legacy behaviour: with private addresses allowed and no CIDR restriction,
        // nothing further needs to be checked (and no DNS lookup is performed).
        if (allowPrivateAddresses && !HasCidrs(allowedCidrs))
            return;

        await ResolveAndValidateAsync(uri.DnsSafeHost, allowPrivateAddresses, allowedCidrs, dnsResolver, ct);
    }

    /// <summary>
    /// Parses an AllowedCidrs list. A bare IP is treated as /32 (IPv4) or /128 (IPv6).
    /// Any malformed entry fails closed with <see cref="SsrfBlockedException"/>.
    /// </summary>
    public static IReadOnlyList<IPNetwork> ParseAllowedCidrs(IReadOnlyList<string>? allowedCidrs)
    {
        if (allowedCidrs is null || allowedCidrs.Count == 0)
            return Array.Empty<IPNetwork>();

        var result = new List<IPNetwork>(allowedCidrs.Count);
        foreach (var raw in allowedCidrs)
        {
            var entry = raw?.Trim();
            if (string.IsNullOrEmpty(entry))
                throw new SsrfBlockedException("AllowedCidrs contains an empty entry (failing closed).");

            if (!entry.Contains('/'))
            {
                if (!IPAddress.TryParse(entry, out var single))
                    throw new SsrfBlockedException($"AllowedCidrs entry '{entry}' is not a valid IP or CIDR (failing closed).");
                if (single.IsIPv4MappedToIPv6) single = single.MapToIPv4();
                result.Add(new IPNetwork(single, single.AddressFamily == AddressFamily.InterNetwork ? 32 : 128));
                continue;
            }

            if (!IPNetwork.TryParse(entry, out var network))
                throw new SsrfBlockedException($"AllowedCidrs entry '{entry}' is not a valid CIDR (failing closed).");
            result.Add(network);
        }
        return result;
    }

    private static bool HasCidrs(IReadOnlyList<string>? allowedCidrs) => allowedCidrs is { Count: > 0 };

    private static void ValidateAddress(string host, IPAddress addr, bool allowPrivateAddresses, IReadOnlyList<IPNetwork> networks)
    {
        var normalized = addr.IsIPv4MappedToIPv6 ? addr.MapToIPv4() : addr;

        if (!allowPrivateAddresses && IsPrivateOrRestrictedAddress(normalized))
            throw new SsrfBlockedException($"Peer host '{host}' resolved to private/restricted IP '{normalized}' (AllowPrivateAddresses=false).");

        if (networks.Count > 0)
        {
            foreach (var net in networks)
            {
                if (net.Contains(normalized))
                    return;
            }
            throw new SsrfBlockedException($"Peer host '{host}' resolved to IP '{normalized}', which is outside the peer's AllowedCidrs.");
        }
    }

    /// <summary>
    /// Resolves <paramref name="host"/> exactly once and validates EVERY returned address.
    /// Returns the validated addresses (IPv4-mapped IPv6 normalized to IPv4) for direct socket connection.
    /// </summary>
    public static async Task<IPAddress[]> ResolveAndValidateAsync(
        string host,
        bool allowPrivateAddresses,
        IReadOnlyList<string>? allowedCidrs = null,
        Func<string, CancellationToken, Task<IPAddress[]>>? dnsResolver = null,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(host))
            throw new SsrfBlockedException("Peer host is empty.");

        var networks = ParseAllowedCidrs(allowedCidrs);
        var trimmedHost = host.Trim().TrimStart('[').TrimEnd(']');

        if (IPAddress.TryParse(trimmedHost, out var literalIp))
        {
            if (literalIp.IsIPv4MappedToIPv6)
                literalIp = literalIp.MapToIPv4();
            if (!allowPrivateAddresses && IsPrivateOrRestrictedAddress(literalIp))
                throw new SsrfBlockedException($"Peer IP '{literalIp}' is a private or restricted address (AllowPrivateAddresses=false).");
            ValidateAddress(trimmedHost, literalIp, allowPrivateAddresses, networks);
            return new[] { literalIp };
        }

        if (!allowPrivateAddresses &&
            (string.Equals(trimmedHost, "localhost", StringComparison.OrdinalIgnoreCase) ||
             trimmedHost.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase)))
        {
            throw new SsrfBlockedException($"Peer host '{trimmedHost}' resolves to loopback (AllowPrivateAddresses=false).");
        }

        var resolve = dnsResolver ?? ((h, token) => Dns.GetHostAddressesAsync(h, token));
        IPAddress[] addresses;
        try
        {
            addresses = await resolve(trimmedHost, ct);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex) when (ex is not SsrfBlockedException)
        {
            throw new SsrfBlockedException($"DNS resolution failed for peer host '{trimmedHost}': {ex.Message}");
        }

        if (addresses is null || addresses.Length == 0)
            throw new SsrfBlockedException($"DNS returned no addresses for peer host '{trimmedHost}'.");

        var validated = new IPAddress[addresses.Length];
        for (var i = 0; i < addresses.Length; i++)
        {
            ValidateAddress(trimmedHost, addresses[i], allowPrivateAddresses, networks);
            validated[i] = addresses[i].IsIPv4MappedToIPv6 ? addresses[i].MapToIPv4() : addresses[i];
        }
        return validated;
    }

    /// <summary>
    /// Builds a <see cref="SocketsHttpHandler.ConnectCallback"/> that resolves DNS once, validates every IP,
    /// and connects directly to a validated IP (no second DNS lookup). Providers are evaluated on every new
    /// connection, so config changes take effect without recreating the HttpClient.
    /// </summary>
    public static Func<SocketsHttpConnectionContext, CancellationToken, ValueTask<Stream>> CreateConnectCallback(
        Func<bool> allowPrivateAddressesProvider,
        Func<IReadOnlyList<string>?>? allowedCidrsProvider = null,
        Func<string, CancellationToken, Task<IPAddress[]>>? dnsResolver = null)
    {
        ArgumentNullException.ThrowIfNull(allowPrivateAddressesProvider);

        return async (context, ct) =>
        {
            var endpoint = context.DnsEndPoint;
            var addresses = await ResolveAndValidateAsync(
                endpoint.Host,
                allowPrivateAddressesProvider(),
                allowedCidrsProvider?.Invoke(),
                dnsResolver,
                ct);

            Exception? last = null;
            foreach (var ip in addresses)
            {
                ct.ThrowIfCancellationRequested();
                var socket = new Socket(ip.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                try
                {
                    await socket.ConnectAsync(new IPEndPoint(ip, endpoint.Port), ct);
                    return new NetworkStream(socket, ownsSocket: true);
                }
                catch (SocketException ex)
                {
                    socket.Dispose();
                    last = ex;
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            }

            if (last is not null)
                System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(last).Throw();
            throw new SsrfBlockedException($"No validated addresses available for peer host '{endpoint.Host}'.");
        };
    }
}
