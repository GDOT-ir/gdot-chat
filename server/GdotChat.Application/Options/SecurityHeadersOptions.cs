namespace GdotChat.Application.Options;

/// <summary>
/// SEC-05: HTTP security response headers and HSTS. Bound from the <c>SecurityHeaders</c> section.
/// Blank string policies are not emitted.
/// </summary>
public sealed class SecurityHeadersOptions
{
    public const string SectionName = "SecurityHeaders";

    /// <summary>Master switch for the security-headers middleware and HSTS.</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>Emit Strict-Transport-Security over HTTPS outside Development/Testing.</summary>
    public bool EnableHsts { get; set; } = true;

    /// <summary>HSTS max-age in days (clamped to at least 1).</summary>
    public int HstsMaxAgeDays { get; set; } = 365;

    public bool HstsIncludeSubDomains { get; set; } = true;

    public bool HstsPreload { get; set; } = false;

    public string ContentSecurityPolicy { get; set; } = "default-src 'none'; frame-ancestors 'none'";

    public string PermissionsPolicy { get; set; } = "camera=(), microphone=(), geolocation=(), payment=(), usb=()";

    public string ReferrerPolicy { get; set; } = "no-referrer";

    public string CrossOriginResourcePolicy { get; set; } = "same-site";
}
