namespace GdotChat.Api.Security;

public enum BoundaryCheck
{
    NotApplicable = 0,
    Enforced = 1,
    PublicMetadata = 2,
    MissingKnownFinding = 3,
}

/// <summary>
/// SEC-81: Declares the trust-boundary security contract on every cross-trust endpoint
/// (S2S, FederationProxy, SealedSender, Kt witness, anonymous onboarding/linking, and public metadata).
/// Enforced by TrustBoundaryContractGuardTests in scripts/security-check.mjs (no exception list).
/// </summary>
[AttributeUsage(AttributeTargets.Method, AllowMultiple = false, Inherited = false)]
public sealed class TrustBoundaryContractAttribute : Attribute
{
    public BoundaryCheck CallerAuthn { get; init; } = BoundaryCheck.Enforced;
    public BoundaryCheck GroupMembership { get; init; } = BoundaryCheck.NotApplicable;
    public BoundaryCheck HomeServerBinding { get; init; } = BoundaryCheck.NotApplicable;
    public BoundaryCheck SignatureVerification { get; init; } = BoundaryCheck.NotApplicable;
    public BoundaryCheck CountCaps { get; init; } = BoundaryCheck.NotApplicable;
    public BoundaryCheck AccessKey { get; init; } = BoundaryCheck.NotApplicable;
    public string GuardTest { get; init; } = string.Empty;
    public string Reason { get; init; } = string.Empty;
}
