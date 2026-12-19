namespace GdotChat.Application.Options;

/// <summary>
/// SEC-02: trusted reverse proxy (Nginx / Caddy / Traefik / Cloudflare) settings. Forwarded client-IP
/// and scheme headers are honoured ONLY when the TCP peer is one of <see cref="KnownProxies"/> or
/// inside one of <see cref="KnownNetworks"/>; anything else is ignored so clients cannot spoof IPs.
/// </summary>
public sealed class ReverseProxyOptions
{
    public const string SectionName = "ReverseProxy";

    /// <summary>When false, forwarded headers are never read (Kestrel exposed directly).</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>Proxy hops to unwind from the right of the header (1..10). 2 for Cloudflare -> Nginx -> Kestrel.</summary>
    public int ForwardLimit { get; set; } = 1;

    /// <summary>Trusted proxy IPs. Defaults to loopback (same-machine proxy). Setting this replaces the defaults.</summary>
    public string[] KnownProxies { get; set; } = ["127.0.0.1", "::1"];

    /// <summary>Trusted proxy CIDRs, e.g. "172.16.0.0/12" (Docker) or "10.0.0.0/8".</summary>
    public string[] KnownNetworks { get; set; } = [];

    /// <summary>Client-IP header: "X-Forwarded-For" (default), "CF-Connecting-IP", "X-Real-IP", ...</summary>
    public string ForwardedForHeaderName { get; set; } = "X-Forwarded-For";

    public string ForwardedProtoHeaderName { get; set; } = "X-Forwarded-Proto";

    /// <summary>Require the for/proto headers to carry the same number of values.</summary>
    public bool RequireHeaderSymmetry { get; set; } = false;
}
