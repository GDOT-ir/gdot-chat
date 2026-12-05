using System.Net;
using Microsoft.AspNetCore.Http;

namespace GdotChat.Api.Security;

/// <summary>
/// Reads the addresses Kestrel will listen on from configuration (urls / --urls /
/// ASPNETCORE_URLS, http_ports / https_ports, Kestrel:Endpoints:*:Url) and decides
/// whether any of them is reachable from outside this machine.
/// </summary>
public static class BindAddresses
{
    /// <summary>Kestrel's default when nothing is configured.</summary>
    public const string KestrelDefault = "http://localhost:5000";

    public static IReadOnlyList<string> FromConfiguration(IConfiguration config)
    {
        var urls = new List<string>();

        void AddSplit(string? value)
        {
            if (string.IsNullOrWhiteSpace(value)) return;
            urls.AddRange(value.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
        }

        AddSplit(config["urls"]);

        // ASPNETCORE_HTTP_PORTS / HTTPS_PORTS (.NET 8) bind every interface.
        foreach (var (key, scheme) in new[] { ("http_ports", "http"), ("https_ports", "https") })
        {
            var ports = config[key];
            if (string.IsNullOrWhiteSpace(ports)) continue;
            foreach (var port in ports.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                urls.Add($"{scheme}://*:{port}");
        }

        foreach (var endpoint in config.GetSection("Kestrel:Endpoints").GetChildren())
        {
            var url = endpoint["Url"];
            if (!string.IsNullOrWhiteSpace(url)) urls.Add(url.Trim());
        }

        return urls.Count == 0 ? [KestrelDefault] : urls;
    }

    /// <summary>True for localhost / 127.0.0.0/8 / ::1 and unix sockets; false for 0.0.0.0, *, +, [::] and real hosts.</summary>
    public static bool IsLoopback(string url)
    {
        BindingAddress parsed;
        try
        {
            parsed = BindingAddress.Parse(url);
        }
        catch (FormatException)
        {
            return false; // unknown form: treat as exposed
        }

        if (parsed.IsUnixPipe) return true;

        var host = parsed.Host.Trim('[', ']');
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase)) return true;
        return IPAddress.TryParse(host, out var ip) && IPAddress.IsLoopback(ip);
    }

    public static IReadOnlyList<string> NonLoopback(IEnumerable<string> urls) =>
        urls.Where(u => !IsLoopback(u)).ToList();
}
