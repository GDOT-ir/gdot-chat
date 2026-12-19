namespace GdotChat.Application.Options;

/// <summary>
/// Round 5 / FEAT-04: optional wake-up push configuration for FCM (Android) and APNs (iOS).
/// Disabled by default so the server makes zero outbound calls unless the operator explicitly enables push.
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

    /// <summary>Optional Apple Push Notification service (APNs) configuration for iOS silent wake-ups.</summary>
    public ApnsPushOptions Apns { get; set; } = new();
}

public sealed class ApnsPushOptions
{
    /// <summary>Must be true along with KeyId, TeamId, BundleId, and KeyPath (or KeyPem) to activate APNs.</summary>
    public bool Enabled { get; set; } = false;

    /// <summary>Path outside the repository to the Apple APNs AuthKey (.p8 PKCS#8 EC private key).</summary>
    public string? KeyPath { get; set; }

    /// <summary>Optional inline PEM content (alternative to KeyPath, useful for secret managers or tests).</summary>
    public string? KeyPem { get; set; }

    /// <summary>10-character Apple APNs Key ID (kid header claim).</summary>
    public string? KeyId { get; set; }

    /// <summary>10-character Apple Developer Team ID (iss payload claim).</summary>
    public string? TeamId { get; set; }

    /// <summary>iOS app bundle identifier sent in the apns-topic header.</summary>
    public string? BundleId { get; set; }

    /// <summary>Use api.sandbox.push.apple.com instead of api.push.apple.com (for development builds).</summary>
    public bool UseSandbox { get; set; } = false;

    /// <summary>Strict timeout for outbound APNs HTTP/2 calls.</summary>
    public int TimeoutSeconds { get; set; } = 4;

    public bool HasRequiredSettings() =>
        Enabled
        && !string.IsNullOrWhiteSpace(KeyId)
        && !string.IsNullOrWhiteSpace(TeamId)
        && !string.IsNullOrWhiteSpace(BundleId)
        && (!string.IsNullOrWhiteSpace(KeyPem)
            || (!string.IsNullOrWhiteSpace(KeyPath) && File.Exists(KeyPath)));
}
