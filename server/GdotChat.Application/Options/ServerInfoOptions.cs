namespace GdotChat.Application.Options;

/// <summary>Round 4: metadata served by GET /v1/server/info.</summary>
public class ServerInfoOptions
{
    public const string SectionName = "Server";

    /// <summary>
    /// Stable UUID identifying this server deployment. When omitted, a deterministic UUID is
    /// derived from the KT public key so dev/test instances still have a stable id across restarts.
    /// Production operators should set Server:ServerId explicitly.
    /// </summary>
    public string? ServerId { get; set; }

    /// <summary>Human-readable server display name shown when adding a server profile.</summary>
    public string Name { get; set; } = "Gdot Server";

    /// <summary>Optional path to a JSON file containing an array of signed pin-rotation statements.</summary>
    public string? PinRotationsPath { get; set; }

    /// <summary>Optional inline signed pin-rotation statements.</summary>
    public List<SignedPinRotationOption> PinRotations { get; set; } = [];

    /// <summary>
    /// Informational CA SPKI pins (base64 SHA-256) advertised by the server. Clients NEVER trust
    /// these automatically — only after user confirmation or a valid signed rotation.
    /// </summary>
    public List<string> CaPins { get; set; } = [];

    /// <summary>Optional public HTTPS URL for this server's privacy policy.</summary>
    public string? PrivacyPolicyUrl { get; set; }

    /// <summary>Optional public HTTPS URL for this server's terms of use.</summary>
    public string? TermsUrl { get; set; }

    /// <summary>Optional operator contact (HTTPS URL, mailto: address, or plain email/handle).</summary>
    public string? OperatorContact { get; set; }
}

public class SignedPinRotationOption
{
    public string Statement { get; set; } = string.Empty;
    public string SignerSpki { get; set; } = string.Empty;
    public string Signature { get; set; } = string.Empty;
}
