namespace GdotChat.Application.Options;

/// <summary>
/// Round 5: optional FCM wake-up push configuration. Disabled by default so the server makes
/// zero outbound calls unless the operator explicitly enables FCM.
/// </summary>
public sealed class PushOptions
{
    public const string SectionName = "Push";

    /// <summary>Must be true AND <see cref="FcmServiceAccountPath"/> set to activate FCM.</summary>
    public bool FcmEnabled { get; set; } = false;

    /// <summary>Path outside the repository to a Firebase service account JSON file.</summary>
    public string? FcmServiceAccountPath { get; set; }

    /// <summary>Optional explicit Firebase project ID (falls back to project_id inside service account JSON).</summary>
    public string? FcmProjectId { get; set; }

    /// <summary>Strict timeout for outbound FCM HTTP calls so server->Google blocks fail fast.</summary>
    public int TimeoutSeconds { get; set; } = 4;
}
