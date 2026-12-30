namespace GdotChat.Application.Options;

/// <summary>
/// Configuration for the locked-down InsPIRe PIR status sidecar (gdot-pir-server).
/// </summary>
public sealed class PirStatusOptions
{
    public const string SectionName = "PirStatus";

    /// <summary>Enables the /v1/status/* endpoints. Defaults to true (approved to switch on before external audit).</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>Path to the local Unix domain socket shared with the locked-down gdot-pir-server container (preferred in production).</summary>
    public string? SocketPath { get; set; }

    /// <summary>Fallback loopback HTTP base URL for local development/tests when SocketPath is unset.</summary>
    public string BaseUrl { get; set; } = "http://127.0.0.1:9105";

    /// <summary>Maximum allowed PIR query payload size in bytes (512 KiB).</summary>
    public int MaxQueryBytes { get; set; } = 512 * 1024;

    /// <summary>Maximum PIR queries allowed per user per minute (anti-DoS).</summary>
    public int QueryPermitLimitPerMinute { get; set; } = 250;

    /// <summary>Maximum slot writes/deletes allowed per user per minute.</summary>
    public int WritePermitLimitPerMinute { get; set; } = 6;

    /// <summary>Maximum metadata reads allowed per user per minute.</summary>
    public int MetaPermitLimitPerMinute { get; set; } = 30;

    /// <summary>Maximum session-key registrations/evictions allowed per user per minute.</summary>
    public int SessionKeyPermitLimitPerMinute { get; set; } = 20;

    /// <summary>HTTP timeout in seconds when calling the sidecar.</summary>
    public int TimeoutSeconds { get; set; } = 5;
}
