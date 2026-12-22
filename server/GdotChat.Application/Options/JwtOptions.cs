namespace GdotChat.Application.Options;

public class JwtOptions
{
    public const string SectionName = "Jwt";

    /// <summary>
    /// HMAC signing key (≥32 chars). From env Jwt__SigningKey / user-secrets — never committed.
    /// When unset: Development on localhost uses a generated per-machine key file, Testing a random
    /// in-process key, everything else refuses to start (see GdotChat.Api.Security.JwtSigningKeyResolver).
    /// </summary>
    public string SigningKey { get; set; } = "";

    /// <summary>
    /// Development only: where the generated per-machine key lives. Default
    /// &lt;LocalApplicationData&gt;/gdot-chat/dev-jwt-signing-key (outside the repo).
    /// </summary>
    public string? DevelopmentKeyFile { get; set; }

    public string Issuer { get; set; } = "gdot-chat";
    public string Audience { get; set; } = "gdot-chat-mobile";
    /// <summary>Short-lived access tokens (Phase 1 step 6): 10 minutes; the refresh token rotates.</summary>
    public int AccessTokenMinutes { get; set; } = 10;
    public int RefreshTokenDays { get; set; } = 30;
    /// <summary>
    /// Lifetime of the narrow-scope background notify JWT (N4-09 Option 3).
    /// Kept longer than AccessTokenMinutes because the full refresh token stays locked behind KEK
    /// while the app is locked; immediately invalidated on device logout/removal via OnTokenValidated
    /// and DeviceConnectionRegistry.DisconnectDevice.
    /// </summary>
    public int NotifyTokenDays { get; set; } = 30;
}
