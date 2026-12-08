namespace GdotChat.Application.Options;

/// <summary>Phase 1 multi-device identity (MIK / signed device lists / KT). Always on since the step-11 cutover.</summary>
public class IdentityOptions
{
    public const string SectionName = "Identity";

    /// <summary>How far a submitted list's issuedAt may be from the server clock.</summary>
    public int MaxIssuedAtSkewSeconds { get; set; } = 300;

    /// <summary>Bound into every login challenge signature (stops replay against another deployment).</summary>
    public string LoginOrigin { get; set; } = "gdot-chat";

    /// <summary>Lifetime of a login challenge.</summary>
    public int ChallengeTtlSeconds { get; set; } = 120;

    /// <summary>Test-only hooks (env GDOT_TEST_HOOKS=1 and environment Testing). Never in production.</summary>
    public bool TestHooksEnabled { get; set; }
}

public class KtOptions
{
    public const string SectionName = "Kt";

    /// <summary>Base64 32-byte Ed25519 seed. env Kt__SigningKey or user-secrets; never committed.</summary>
    public string? SigningKey { get; set; }

    /// <summary>Development only: where the per-machine generated key lives (outside the repo).</summary>
    public string? DevelopmentKeyFile { get; set; }
}
