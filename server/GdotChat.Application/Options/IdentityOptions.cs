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

public class KtWitnessOption
{
    /// <summary>Stable witness identifier (e.g. "witness-1").</summary>
    public string Id { get; set; } = string.Empty;

    /// <summary>Base64-encoded 32-byte raw Ed25519 public key.</summary>
    public string PublicKey { get; set; } = string.Empty;

    /// <summary>Optional URL for server-to-witness pull collection (e.g. http://192.168.1.20:8088/cosignature).</summary>
    public string? Url { get; set; }
}

public class KtOptions
{
    public const string SectionName = "Kt";

    /// <summary>Base64 32-byte Ed25519 seed. env Kt__SigningKey or user-secrets; never committed.</summary>
    public string? SigningKey { get; set; }

    /// <summary>Development only: where the per-machine generated key lives (outside the repo).</summary>
    public string? DevelopmentKeyFile { get; set; }

    /// <summary>Round 6 Part 6b: configured independent KT witnesses.</summary>
    public List<KtWitnessOption> Witnesses { get; set; } = [];

    /// <summary>
    /// Recommended witness quorum M (0..Witnesses.Count). When null, defaults to Witnesses.Count
    /// (all configured witnesses required, or 0 if none configured). Explicit 0 = intranet / no witnesses.
    /// </summary>
    public int? WitnessQuorum { get; set; }

    /// <summary>Poll interval for server-to-witness pull collector (only active when a witness has Url set).</summary>
    public int WitnessPollIntervalSeconds { get; set; } = 300;

    /// <summary>Maximum witness cosignature age (seconds) considered fresh.</summary>
    public int WitnessMaxAgeSeconds { get; set; } = 86400;

    /// <summary>
    /// PERF-11: maximum number of complete internal KT Merkle nodes kept in the in-memory LRU cache
    /// (public, immutable subtree hashes; ~100 bytes each). 0 disables the cache.
    /// </summary>
    public int NodeCacheCapacity { get; set; } = 16_384;
}
