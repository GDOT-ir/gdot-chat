using System.Globalization;
using System.Text.RegularExpressions;

namespace GdotChat.Application.Options;

/// <summary>
/// Round 9: Server-to-Server Federation options.
/// OFF by default (Enabled = false). Only explicitly allow-listed peers in <see cref="Peers"/>
/// are permitted to communicate over /v1/s2s/*.
/// </summary>
public sealed class FederationOptions
{
    public const string SectionName = "Federation";

    public bool Enabled { get; set; } = false;
    public string ServerDomain { get; set; } = string.Empty;

    /// <summary>Base64-encoded 32-byte Ed25519 private seed (never committed to git).</summary>
    public string? SigningPrivateKeyBase64 { get; set; }

    /// <summary>Alias for <see cref="SigningPrivateKeyBase64"/> (e.g. Federation__SigningKey).</summary>
    public string? SigningKey { get; set; }

    /// <summary>Optional external file path containing the base64 32-byte Ed25519 seed.</summary>
    public string? SigningKeyPath { get; set; }

    /// <summary>
    /// When false (default), SSRF guard rejects loopback, RFC1918, link-local, and metadata IPs.
    /// Set true only for intranet / LAN / localhost test deployments.
    /// </summary>
    public bool AllowPrivateAddresses { get; set; } = false;

    public int ClockSkewSeconds { get; set; } = 60;
    public int OutboxPollIntervalMs { get; set; } = 5000;
    public int OutboxMaxAttempts { get; set; } = 12;
    public int OutboxTtlHours { get; set; } = 72;

    /// <summary>PERF-03: max rows claimed per worker batch (clamped 1..500).</summary>
    public int OutboxBatchSize { get; set; } = 50;
    /// <summary>PERF-03: max rows per peer in one batch so one backed-up peer cannot starve others (clamped &gt;= 1).</summary>
    public int OutboxMaxPerPeerPerBatch { get; set; } = 10;
    /// <summary>PERF-03: distinct peers dispatched in parallel (clamped 1..64).</summary>
    public int OutboxMaxConcurrentPeers { get; set; } = 8;
    /// <summary>PERF-03: processing lease length; expired leases are reclaimed (clamped &gt;= 5).</summary>
    public int OutboxLeaseSeconds { get; set; } = 120;
    /// <summary>PERF-03: days delivered/dead-letter rows are kept before purge (clamped &gt;= 1).</summary>
    public int OutboxRetentionDays { get; set; } = 7;
    /// <summary>PERF-03: rows deleted per purge statement (&lt;= 0 falls back to 1000).</summary>
    public int OutboxPurgeBatchSize { get; set; } = 1000;
    /// <summary>PERF-03: minutes between retention purges (clamped &gt;= 1).</summary>
    public int OutboxPurgeIntervalMinutes { get; set; } = 60;

    public int EffectiveOutboxBatchSize => Math.Clamp(OutboxBatchSize, 1, 500);
    public int EffectiveOutboxMaxPerPeerPerBatch => Math.Max(1, OutboxMaxPerPeerPerBatch);
    public int EffectiveOutboxMaxConcurrentPeers => Math.Clamp(OutboxMaxConcurrentPeers, 1, 64);
    public int EffectiveOutboxLeaseSeconds => Math.Max(5, OutboxLeaseSeconds);
    public int EffectiveOutboxRetentionDays => Math.Max(1, OutboxRetentionDays);
    public int EffectiveOutboxPurgeBatchSize => OutboxPurgeBatchSize <= 0 ? 1000 : OutboxPurgeBatchSize;
    public int EffectiveOutboxPurgeIntervalMinutes => Math.Max(1, OutboxPurgeIntervalMinutes);
    public int DefaultPeerRateLimitPerMinute { get; set; } = 300;

    /// <summary>
    /// SEC-01 Option 2: Per-(deviceId, destinationDomain) fair-share budgets per window
    /// so one noisy device cannot exhaust outbound S2S capacity or trip the peer circuit breaker.
    /// Set <= 0 to disable a category's fair-share cap.
    /// </summary>
    public int PerDevicePerPeerLookupPerMinute { get; set; } = 15;
    public int PerDevicePerPeerSendPerMinute { get; set; } = 30;
    /// <summary>PERF-10 Option 2: per-chunk federated downloads (one ~4 MiB chunk per request); sized like Attachments:ChunkPermitLimit (180/min) so a 10-50 chunk file is not throttled.</summary>
    public int PerDevicePerPeerMediaPerMinute { get; set; } = 180;
    public int DevicePeerRateLimitWindowSeconds { get; set; } = 60;
    public int DevicePeerRateLimitMaxBuckets { get; set; } = 100_000;

    public int CircuitBreakerFailureThreshold { get; set; } = 5;
    public int CircuitBreakerOpenSeconds { get; set; } = 60;
    /// <summary>Maximum accepted inbound /v1/s2s/* request body size (bytes). Values below 1024 are clamped to 1024 when used.</summary>
    public int MaxS2SRequestBodyBytes { get; set; } = 2 * 1024 * 1024;

    /// <summary>Effective S2S body cap (never below 1 KB so a misconfigured value cannot disable or break S2S).</summary>
    public int EffectiveMaxS2SRequestBodyBytes => Math.Max(1024, MaxS2SRequestBodyBytes);

    /// <summary>
    /// SEC-111: default cap on an outbound S2S JSON/text response body (16 MiB). Sized above the largest
    /// legitimate peer response: a device-list page of 64 signed lists of up to 64 KiB each, base64-encoded
    /// (about 5.6 MiB), plus key-transparency proofs. The inbound 2 MiB request cap is too small for that page.
    /// </summary>
    public const int DefaultMaxS2SResponseBodyBytes = 16 * 1024 * 1024;

    /// <summary>Maximum accepted outbound S2S JSON/text response body size (bytes). Values below 1024 are clamped to 1024 when used.</summary>
    public int MaxS2SResponseBodyBytes { get; set; } = DefaultMaxS2SResponseBodyBytes;

    /// <summary>Effective outbound S2S response cap (never below 1 KB).</summary>
    public int EffectiveMaxS2SResponseBodyBytes => Math.Max(1024, MaxS2SResponseBodyBytes);

    /// <summary>Default maximum federated attachment proxy size (1 GiB, matching Attachments:MaxSizeBytes and client MAX_ATTACHMENT_BYTES).</summary>
    public const long DefaultMaxAttachmentProxyBytes = 1024L * 1024L * 1024L;

    /// <summary>Maximum federated attachment proxy size in bytes (default 1 GiB). Values <= 0 fall back to 1 GiB.</summary>
    public long MaxAttachmentProxyBytes { get; set; } = DefaultMaxAttachmentProxyBytes;

    /// <summary>Effective federated attachment proxy cap (always positive; values <= 0 fall back to 1 GiB).</summary>
    public long EffectiveMaxAttachmentProxyBytes =>
        MaxAttachmentProxyBytes > 0 ? MaxAttachmentProxyBytes : DefaultMaxAttachmentProxyBytes;

    /// <summary>
    /// PERF-12: Optional Redis connection string dedicated to Federation &amp; Mesh state.
    /// When omitted, Federation automatically reuses <c>SignalR:RedisConnectionString</c> if configured;
    /// when neither is configured, state stays in-memory (single-replica mode).
    /// </summary>
    public string? RedisConnectionString { get; set; }

    /// <summary>True when <see cref="RedisConnectionString"/> is configured.</summary>
    public bool HasRedisState => !string.IsNullOrWhiteSpace(RedisConnectionString);

    /// <summary>D-04 Option A+: destination-encrypted dynamic S2S mesh / relay routing options (OFF by default).</summary>
    public FederationRelayOptions Relay { get; set; } = new();

    public List<FederationPeerConfig> Peers { get; set; } = new();

    public string? EffectiveSigningKey =>
        !string.IsNullOrWhiteSpace(SigningPrivateKeyBase64) ? SigningPrivateKeyBase64 : SigningKey;
}

/// <summary>
/// D-04 Option A+: configuration for destination-encrypted dynamic S2S mesh / relay routing.
/// Completely opt-in (<see cref="Enabled"/> defaults to false) with hard bounds on hop count,
/// rate limits, body size, and black-hole detection.
/// </summary>
public sealed class FederationRelayOptions
{
    public const int AbsoluteMaxHopsCap = 5;
    public const int DefaultMaxRelayBodyBytes = 1024 * 1024;

    public bool Enabled { get; set; } = false;

    /// <summary>
    /// Optional explicit base64-encoded 32-byte X25519 private key for decrypting inbound relay envelopes.
    /// When omitted and federation is enabled with an Ed25519 seed, a domain-separated X25519 key is
    /// derived deterministically via HKDF-SHA256.
    /// </summary>
    public string? EncryptionPrivateKeyBase64 { get; set; }

    /// <summary>Optional external file path containing the base64 32-byte X25519 private key.</summary>
    public string? EncryptionKeyPath { get; set; }

    public int DefaultMaxHops { get; set; } = 3;
    public int MaxHopsCap { get; set; } = AbsoluteMaxHopsCap;
    public int GossipIntervalSeconds { get; set; } = 60;
    public int RouteTtlSeconds { get; set; } = 300;
    public int EnvelopeTtlSeconds { get; set; } = 3600;
    public int SeenEntryRetentionHours { get; set; } = 72;
    public int RelayRateLimitPerMinute { get; set; } = 120;
    public int RouteRateLimitPerMinute { get; set; } = 30;
    public int MaxRelayBodyBytes { get; set; } = DefaultMaxRelayBodyBytes;
    public int MaxRouteAnnouncementDestinations { get; set; } = 200;
    public int MaxDisjointFailoverPaths { get; set; } = 2;
    public int BlackHoleThreshold { get; set; } = 3;
    public int BlackHoleGraceSeconds { get; set; } = 30;
    public int RouteCircuitOpenSeconds { get; set; } = 120;

    /// <summary>Optional admin-pinned per-destination backup relay peer overrides (highest routing priority).</summary>
    public List<StaticRelayRouteConfig> StaticRoutes { get; set; } = new();

    /// <summary>Optional global fallback relay peers when no specific override or dynamic route is available.</summary>
    public List<string> DefaultRelayPeers { get; set; } = new();

    public int EffectiveMaxHops =>
        Math.Clamp(Math.Min(Math.Max(1, DefaultMaxHops), Math.Clamp(MaxHopsCap, 1, AbsoluteMaxHopsCap)), 1, AbsoluteMaxHopsCap);
    public int EffectiveGossipIntervalSeconds => Math.Clamp(GossipIntervalSeconds, 5, 3600);
    public int EffectiveRouteTtlSeconds => Math.Clamp(RouteTtlSeconds, 30, 3600);
    public int EffectiveEnvelopeTtlSeconds => Math.Clamp(EnvelopeTtlSeconds, 60, 72 * 3600);
    public int EffectiveSeenEntryRetentionHours => Math.Clamp(SeenEntryRetentionHours, 1, 168);
    public int EffectiveRelayRateLimitPerMinute => Math.Max(1, RelayRateLimitPerMinute);
    public int EffectiveRouteRateLimitPerMinute => Math.Max(1, RouteRateLimitPerMinute);
    public int EffectiveMaxRelayBodyBytes => Math.Clamp(MaxRelayBodyBytes, 4096, 2 * 1024 * 1024);
    public int EffectiveMaxRouteAnnouncementDestinations => Math.Clamp(MaxRouteAnnouncementDestinations, 1, 1000);
    public int EffectiveMaxDisjointFailoverPaths => Math.Clamp(MaxDisjointFailoverPaths, 1, 3);
    public int EffectiveBlackHoleThreshold => Math.Max(1, BlackHoleThreshold);
    public int EffectiveBlackHoleGraceSeconds => Math.Max(1, BlackHoleGraceSeconds);
    public int EffectiveRouteCircuitOpenSeconds => Math.Max(5, RouteCircuitOpenSeconds);
}

public sealed class StaticRelayRouteConfig
{
    public string DestinationDomain { get; set; } = string.Empty;
    public List<string> RelayPeers { get; set; } = new();
}

public sealed class FederationPeerConfig
{
    public string Domain { get; set; } = string.Empty;
    public string BaseUrl { get; set; } = string.Empty;

    /// <summary>Base64-encoded 32-byte Ed25519 S2S request-signing public key.</summary>
    public string PublicKeyBase64 { get; set; } = string.Empty;

    /// <summary>Alias for <see cref="PublicKeyBase64"/>.</summary>
    public string? SigningPublicKey { get; set; }

    /// <summary>D-04: optional pinned base64-encoded 32-byte X25519 relay encryption public key.</summary>
    public string? RelayEncryptionPublicKey { get; set; }

    public string? KtPublicKey { get; set; }
    public string? SenderCertPublicKey { get; set; }
    public string? LibSignalTrustRootPublicKey { get; set; }
    public List<string> CaPins { get; set; } = new();

    /// <summary>
    /// SEC-06: optional per-peer IP allow-list (CIDRs or single IPs). When non-empty, EVERY resolved IP
    /// for this peer must match an entry, even when AllowPrivateAddresses = true. Malformed entries fail closed.
    /// </summary>
    public List<string> AllowedCidrs { get; set; } = new();
    public bool Enabled { get; set; } = true;
    public bool AllowGroups { get; set; } = true;
    public bool AllowMedia { get; set; } = true;
    /// <summary>D-04: opt-in per-peer permission to send/receive relay transit packets and route gossip.</summary>
    public bool AllowRelayTransit { get; set; } = false;
    public int? MaxRequestsPerMinute { get; set; }

    public string EffectivePublicKeyBase64 =>
        !string.IsNullOrWhiteSpace(PublicKeyBase64) ? PublicKeyBase64 : (SigningPublicKey ?? string.Empty);
}

/// <summary>
/// Strict canonicalization for federated server domains (lowercase, no path traversal, no userinfo).
/// Allows optional numeric :port for dev/intranet peers.
/// </summary>
public static partial class FederationDomain
{
    // SEC-58: Escaped literal dot, linear-time NonBacktracking mode with bounded match timeout,
    // strictly ASCII lowercase DNS labels (1..63 chars each, IDNs must arrive as punycode xn--...).
    [GeneratedRegex(@"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$", RegexOptions.NonBacktracking, matchTimeoutMilliseconds: 250)]
    private static partial Regex HostnameRegex();

    public static bool TryNormalize(string? raw, out string normalized)
    {
        normalized = string.Empty;
        if (string.IsNullOrWhiteSpace(raw)) return false;

        var rawTrimmed = raw.Trim();
        if (rawTrimmed.Length is 0 or > 253) return false;

        // SEC-58: Reject all non-ASCII characters BEFORE lowercasing so lookalikes, bidi/format
        // controls, and Unicode case-folding chars (e.g. Kelvin sign U+212A -> 'k') cannot pass.
        // Internationalized domain names must be supplied in ASCII punycode form (xn--...).
        foreach (var ch in rawTrimmed)
        {
            if (ch > 0x7F || char.IsControl(ch) || char.IsWhiteSpace(ch) || ch is '/' or '\\' or '?' or '#' or '@' or '%')
                return false;
        }

        var trimmed = rawTrimmed.ToLowerInvariant();

        string hostPart = trimmed;
        string? portPart = null;

        var colonIdx = trimmed.IndexOf(':');
        if (colonIdx >= 0)
        {
            // Only one colon allowed (host:port)
            if (trimmed.IndexOf(':', colonIdx + 1) >= 0) return false;
            hostPart = trimmed[..colonIdx];
            portPart = trimmed[(colonIdx + 1)..];
            if (!int.TryParse(portPart, NumberStyles.None, CultureInfo.InvariantCulture, out var port) || port is < 1 or > 65535)
                return false;
            // Canonicalize leading zeros in port
            portPart = port.ToString(CultureInfo.InvariantCulture);
        }

        if (hostPart.EndsWith('.'))
            hostPart = hostPart[..^1];

        if (hostPart.Length is 0 or > 253 || hostPart.Contains("..", StringComparison.Ordinal))
            return false;

        foreach (var label in hostPart.Split('.'))
        {
            if (label.Length is 0 or > 63)
                return false;
        }

        if (!HostnameRegex().IsMatch(hostPart))
            return false;

        normalized = portPart is null ? hostPart : $"{hostPart}:{portPart}";
        return true;
    }

    public static string NormalizeOrThrow(string? raw, string paramName = "domain")
    {
        if (!TryNormalize(raw, out var normalized))
            throw new ArgumentException($"Invalid federated server domain: {raw}", paramName);
        return normalized;
    }
}
