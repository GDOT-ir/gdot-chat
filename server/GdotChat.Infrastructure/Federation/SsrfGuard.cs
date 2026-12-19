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
    public static bool IsPrivateOrRestrictedAddress(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6)
            ip = ip.MapToIPv4();

        if (IPAddress.IsLoopback(ip))
            return true;

        if (ip.Equals(IPAddress.Any) || ip.Equals(IPAddress.IPv6Any) || ip.Equals(IPAddress.None) || ip.Equals(IPAddress.IPv6None))
            return true;

        if (ip.AddressFamily == AddressFamily.InterNetwork)
        {
            var b = ip.GetAddressBytes();
            // 0.0.0.0/8 (current network)
            if (b[0] == 0) return true;
            // 10.0.0.0/8 (RFC1918)
            if (b[0] == 10) return true;
            // 100.64.0.0/10 (CGNAT RFC6598)
            if (b[0] == 100 && b[1] >= 64 && b[1] <= 127) return true;
            // 127.0.0.0/8 (loopback)
            if (b[0] == 127) return true;
            // 169.254.0.0/16 (link-local + cloud metadata 169.254.169.254)
            if (b[0] == 169 && b[1] == 254) return true;
            // 172.16.0.0/12 (RFC1918)
            if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;
            // 192.0.0.0/24 (IETF protocol assignments, RFC 6890)
            if (b[0] == 192 && b[1] == 0 && b[2] == 0) return true;
            // 192.168.0.0/16 (RFC1918)
            if (b[0] == 192 && b[1] == 168) return true;
            // 198.18.0.0/15 (benchmarking, RFC 2544)
            if (b[0] == 198 && (b[1] == 18 || b[1] == 19)) return true;
            // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
            if (b[0] >= 224) return true;
            return false;
        }

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            if (ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || ip.IsIPv6Multicast || ip.IsIPv6UniqueLocal)
                return true;
            var b = ip.GetAddressBytes();
            // fc00::/7 (Unique Local Address)
            if ((b[0] & 0xfe) == 0xfc) return true;
            // fe80::/10 (Link-local)
            if (b[0] == 0xfe && (b[1] & 0xc0) == 0x80) return true;
            // 64:ff9b::/96 (RFC 6052 NAT64 well-known prefix; embeds arbitrary IPv4 incl. 169.254.169.254)
            if (b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b &&
                b[4] == 0 && b[5] == 0 && b[6] == 0 && b[7] == 0 && b[8] == 0 && b[9] == 0 && b[10] == 0 && b[11] == 0)
                return true;
            // 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
            if (b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && b[4] == 0x00 && b[5] == 0x01)
                return true;
            // 2001:db8::/32 (documentation, RFC 3849)
            if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8)
                return true;
            return false;
        }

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
