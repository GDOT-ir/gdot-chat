namespace GdotChat.Application.Options;

public class SealedSenderOptions
{
    public const string SectionName = "SealedSender";

    /// <summary>Enable sealed-sender endpoints and publish senderCertPublicKey in /v1/server/info.</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>Optional cutover switch: when true, identified POST /v1/messages is refused.</summary>
    public bool RequireSealed { get; set; } = false;

    /// <summary>Base64 32-byte Ed25519 seed for signing gdot/sender-cert/v1 certificates.</summary>
    public string? CertSigningKey { get; set; }

    /// <summary>Optional Development-only key file path outside the repo.</summary>
    public string? DevelopmentKeyFile { get; set; }

    /// <summary>Sender certificate lifetime in hours (default 24h).</summary>
    public int CertTtlHours { get; set; } = 24;

    /// <summary>Max undelivered sealed envelopes per recipient device.</summary>
    public int MaxPendingSealedPerDevice { get; set; } = 500;

    /// <summary>Extra byte budget over RelayOptions.MaxCiphertextBytes for the sealed outer wrapper + padding.</summary>
    public int SealedWrapperOverheadBytes { get; set; } = 2048;

    /// <summary>One-time anonymous attachment upload token lifetime in minutes.</summary>
    public int UploadTokenTtlMinutes { get; set; } = 15;
}
