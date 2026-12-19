using System.Net;
using System.Net.Sockets;

namespace GdotChat.Infrastructure.Federation;

public sealed class SsrfBlockedException : InvalidOperationException
{
    public SsrfBlockedException(string message) : base(message) { }
}

/// <summary>
/// Rejects loopback, RFC1918, link-local (including cloud metadata 169.254.169.254),
/// CGNAT, unspecified, and multicast addresses unless <c>allowPrivateAddresses</c> is true.
/// </summary>
public static class SsrfGuard
{
    public static bool IsPrivateOrRestrictedAddress(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6)
            ip = ip.MapToIPv4();

        if (IPAddress.IsLoopback(ip))
            return true;

        if (ip.Equals(IPAddress.Any) || ip.Equals(IPAddress.IPv6Any) || ip.Equals(IPAddress.None))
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
            // 192.168.0.0/16 (RFC1918)
            if (b[0] == 192 && b[1] == 168) return true;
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
            return false;
        }

        return true;
    }

    public static async Task ValidateUriAsync(
        Uri uri,
        bool allowPrivateAddresses,
        Func<string, CancellationToken, Task<IPAddress[]>>? dnsResolver = null,
        CancellationToken ct = default)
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

        if (allowPrivateAddresses)
            return;

        var host = uri.DnsSafeHost;
        if (string.IsNullOrWhiteSpace(host))
            throw new SsrfBlockedException("Peer BaseUrl host is empty.");

        if (IPAddress.TryParse(host, out var literalIp))
        {
            if (IsPrivateOrRestrictedAddress(literalIp))
                throw new SsrfBlockedException($"Peer IP '{literalIp}' is a private or restricted address (AllowPrivateAddresses=false).");
            return;
        }

        if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase) ||
            host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsrfBlockedException($"Peer host '{host}' resolves to loopback (AllowPrivateAddresses=false).");
        }

        var resolve = dnsResolver ?? ((h, token) => Dns.GetHostAddressesAsync(h, token));
        IPAddress[] addresses;
        try
        {
            addresses = await resolve(host, ct);
        }
        catch (Exception ex) when (ex is not SsrfBlockedException)
        {
            throw new SsrfBlockedException($"DNS resolution failed for peer host '{host}': {ex.Message}");
        }

        if (addresses.Length == 0)
            throw new SsrfBlockedException($"DNS returned no addresses for peer host '{host}'.");

        foreach (var addr in addresses)
        {
            if (IsPrivateOrRestrictedAddress(addr))
                throw new SsrfBlockedException($"Peer host '{host}' resolved to private/restricted IP '{addr}' (AllowPrivateAddresses=false).");
        }
    }
}
