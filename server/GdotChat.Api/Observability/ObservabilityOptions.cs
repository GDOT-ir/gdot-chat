namespace GdotChat.Api.Observability;

public sealed class ObservabilityOptions
{
    public const string SectionName = "Observability";

    /// <summary>
    /// Allow scraping /metrics from RFC 1918 / ULA internal Docker networks in addition to loopback.
    /// Forwarded requests (carrying X-Forwarded-For or Forwarded) are always rejected.
    /// </summary>
    public bool AllowPrivateNetworkMetrics { get; set; } = true;

    /// <summary>
    /// Optional additional IPs or CIDRs permitted to scrape /metrics (e.g. "10.20.0.5" or "10.20.0.0/24").
    /// </summary>
    public string[] AllowedMetricsCidrs { get; set; } = [];
}
