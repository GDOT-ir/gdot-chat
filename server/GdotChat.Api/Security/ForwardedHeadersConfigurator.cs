using System.Globalization;
using System.Net;
using System.Net.Sockets;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.HttpOverrides;
using AspNetIPNetwork = Microsoft.AspNetCore.HttpOverrides.IPNetwork;

namespace GdotChat.Api.Security;

/// <summary>
/// SEC-02: maps <see cref="ReverseProxyOptions"/> onto <see cref="ForwardedHeadersOptions"/>. The framework
/// defaults are cleared and replaced strictly by configuration; any malformed entry throws at startup
/// (fail fast) instead of silently widening or dropping the trust list.
/// </summary>
public static class ForwardedHeadersConfigurator
{
    public const int MaxForwardLimit = 10;

    /// <summary>
    /// Reads the section. Arrays REPLACE the defaults when present (the stock binder would append
    /// configured entries to the loopback defaults, so loopback could never be removed).
    /// </summary>
    public static ReverseProxyOptions Read(IConfiguration configuration)
    {
        var section = configuration.GetSection(ReverseProxyOptions.SectionName);
        var opts = new ReverseProxyOptions();
        if (bool.TryParse(section["Enabled"], out var enabled)) opts.Enabled = enabled;
        if (section["ForwardLimit"] is { } limit)
        {
            if (!int.TryParse(limit, NumberStyles.Integer, CultureInfo.InvariantCulture, out var l))
                throw new InvalidOperationException($"ReverseProxy:ForwardLimit '{limit}' is not an integer.");
            opts.ForwardLimit = l;
        }
        if (section["ForwardedForHeaderName"] is { } ffh) opts.ForwardedForHeaderName = ffh;
        if (section["ForwardedProtoHeaderName"] is { } fph) opts.ForwardedProtoHeaderName = fph;
        if (bool.TryParse(section["RequireHeaderSymmetry"], out var sym)) opts.RequireHeaderSymmetry = sym;
        var proxies = section.GetSection("KnownProxies");
        if (proxies.Exists()) opts.KnownProxies = proxies.GetChildren().Select(c => c.Value ?? "").ToArray();
        var networks = section.GetSection("KnownNetworks");
        if (networks.Exists()) opts.KnownNetworks = networks.GetChildren().Select(c => c.Value ?? "").ToArray();
        return opts;
    }

    public static void Configure(ForwardedHeadersOptions target, ReverseProxyOptions source)
    {
        ArgumentNullException.ThrowIfNull(target);
        ArgumentNullException.ThrowIfNull(source);

        target.KnownProxies.Clear();
        target.KnownNetworks.Clear();

        if (!source.Enabled)
        {
            target.ForwardedHeaders = ForwardedHeaders.None;
            return;
        }

        if (source.ForwardLimit < 1 || source.ForwardLimit > MaxForwardLimit)
            throw new InvalidOperationException(
                $"ReverseProxy:ForwardLimit must be between 1 and {MaxForwardLimit} (was {source.ForwardLimit}).");
        if (string.IsNullOrWhiteSpace(source.ForwardedForHeaderName))
            throw new InvalidOperationException("ReverseProxy:ForwardedForHeaderName must not be blank.");
        if (string.IsNullOrWhiteSpace(source.ForwardedProtoHeaderName))
            throw new InvalidOperationException("ReverseProxy:ForwardedProtoHeaderName must not be blank.");

        foreach (var raw in source.KnownProxies ?? [])
        {
            var ip = ParseIp(raw, "ReverseProxy:KnownProxies");
            AddProxy(target, ip);
            // A dual-stack socket reports IPv4 peers as ::ffff:a.b.c.d: trust both spellings.
            if (ip.AddressFamily == AddressFamily.InterNetwork) AddProxy(target, ip.MapToIPv6());
            else if (ip.IsIPv4MappedToIPv6) AddProxy(target, ip.MapToIPv4());
        }

        foreach (var raw in source.KnownNetworks ?? [])
            target.KnownNetworks.Add(ParseNetwork(raw));

        target.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
        target.ForwardLimit = source.ForwardLimit;
        target.ForwardedForHeaderName = source.ForwardedForHeaderName.Trim();
        target.ForwardedProtoHeaderName = source.ForwardedProtoHeaderName.Trim();
        target.RequireHeaderSymmetry = source.RequireHeaderSymmetry;
    }

    private static void AddProxy(ForwardedHeadersOptions target, IPAddress ip)
    {
        if (!target.KnownProxies.Contains(ip)) target.KnownProxies.Add(ip);
    }

    private static IPAddress ParseIp(string? raw, string setting)
    {
        var s = raw?.Trim() ?? "";
        // IPAddress.TryParse accepts shorthand like "1" or "10.1" (= 0.0.0.1 / 10.0.0.1): refuse it.
        var looksV4 = s.Count(c => c == '.') == 3 && !s.Contains(':');
        var looksV6 = s.Contains(':');
        if (s.Length == 0 || (!looksV4 && !looksV6) || !IPAddress.TryParse(s, out var ip))
            throw new InvalidOperationException($"{setting}: '{raw}' is not a valid IP address.");
        return ip;
    }

    private static AspNetIPNetwork ParseNetwork(string? raw)
    {
        const string setting = "ReverseProxy:KnownNetworks";
        var s = raw?.Trim() ?? "";
        var slash = s.IndexOf('/');
        if (slash <= 0 || slash != s.LastIndexOf('/') || slash == s.Length - 1)
            throw new InvalidOperationException($"{setting}: '{raw}' is not CIDR notation (expected e.g. 10.0.0.0/8).");
        var ip = ParseIp(s[..slash], setting);
        var prefixText = s[(slash + 1)..];
        var max = ip.AddressFamily == AddressFamily.InterNetwork ? 32 : 128;
        if (!prefixText.All(char.IsAsciiDigit)
            || !int.TryParse(prefixText, NumberStyles.None, CultureInfo.InvariantCulture, out var prefix)
            || prefix < 0 || prefix > max)
            throw new InvalidOperationException($"{setting}: '{raw}' has an invalid prefix length (0-{max}).");
        return new AspNetIPNetwork(ip, prefix);
    }
}
