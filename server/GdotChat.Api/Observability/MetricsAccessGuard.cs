using System.Globalization;
using System.Net;
using System.Net.Sockets;

namespace GdotChat.Api.Observability;

/// <summary>
/// Restricts /metrics to direct loopback or private-network scrapes.
/// Any request carrying forwarded proxy headers (X-Forwarded-For or Forwarded) is rejected.
/// </summary>
public static class MetricsAccessGuard
{
    public static bool IsAllowed(HttpContext context, ObservabilityOptions options, bool isTesting)
    {
        // Never allow /metrics through a reverse proxy / forwarded public caller.
        if (context.Request.Headers.ContainsKey("X-Forwarded-For")
            || context.Request.Headers.ContainsKey("Forwarded"))
        {
            return false;
        }

        var remoteIp = context.Connection.RemoteIpAddress;
        if (remoteIp is null)
            return isTesting;

        var ip = remoteIp.IsIPv4MappedToIPv6 ? remoteIp.MapToIPv4() : remoteIp;

        if (IPAddress.IsLoopback(ip))
            return true;

        if (options.AllowPrivateNetworkMetrics && IsPrivateNetwork(ip))
            return true;

        foreach (var raw in options.AllowedMetricsCidrs ?? [])
        {
            if (MatchesEntry(ip, raw))
                return true;
        }

        return false;
    }

    private static bool IsPrivateNetwork(IPAddress ip)
    {
        if (ip.AddressFamily == AddressFamily.InterNetwork)
        {
            var b = ip.GetAddressBytes();
            if (b[0] == 10) return true;                                  // 10.0.0.0/8
            if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;     // 172.16.0.0/12
            if (b[0] == 192 && b[1] == 168) return true;                  // 192.168.0.0/16
            return false;
        }

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            var b = ip.GetAddressBytes();
            // fc00::/7 (Unique Local Address)
            return (b[0] & 0xFE) == 0xFC;
        }

        return false;
    }

    private static bool MatchesEntry(IPAddress candidate, string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var s = raw.Trim();
        var slash = s.IndexOf('/');
        if (slash < 0)
        {
            if (!IPAddress.TryParse(s, out var exact)) return false;
            var normalized = exact.IsIPv4MappedToIPv6 ? exact.MapToIPv4() : exact;
            return normalized.Equals(candidate);
        }

        var prefixStr = s[..slash].Trim();
        var bitsStr = s[(slash + 1)..].Trim();
        if (!IPAddress.TryParse(prefixStr, out var prefix)
            || !int.TryParse(bitsStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var prefixLen))
        {
            return false;
        }

        var normPrefix = prefix.IsIPv4MappedToIPv6 ? prefix.MapToIPv4() : prefix;
        if (normPrefix.AddressFamily != candidate.AddressFamily) return false;

        var prefixBytes = normPrefix.GetAddressBytes();
        var candidateBytes = candidate.GetAddressBytes();
        var maxBits = prefixBytes.Length * 8;
        if (prefixLen < 0 || prefixLen > maxBits) return false;

        var fullBytes = prefixLen / 8;
        var remBits = prefixLen % 8;

        for (var i = 0; i < fullBytes; i++)
        {
            if (prefixBytes[i] != candidateBytes[i]) return false;
        }

        if (remBits > 0)
        {
            var mask = (byte)(0xFF << (8 - remBits));
            if ((prefixBytes[fullBytes] & mask) != (candidateBytes[fullBytes] & mask)) return false;
        }

        return true;
    }
}
