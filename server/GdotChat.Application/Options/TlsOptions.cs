namespace GdotChat.Application.Options;

/// <summary>
/// Round 4: optional Kestrel TLS certificate configuration for project-CA or custom HTTPS serving.
/// When CertificatePath is empty, Kestrel keeps its existing HTTP/default behaviour.
/// </summary>
public class TlsOptions
{
    public const string SectionName = "Tls";

    /// <summary>Path to a PFX/P12 bundle OR a PEM fullchain file (leaf followed by intermediate CA).</summary>
    public string? CertificatePath { get; set; }

    /// <summary>Path to the PEM private key when CertificatePath is a PEM file.</summary>
    public string? KeyPath { get; set; }

    /// <summary>Password for PFX/P12 bundles (pass via environment variable or user-secrets; never commit).</summary>
    public string? CertificatePassword { get; set; }

    /// <summary>Whether to require mutual TLS client certificates (default false).</summary>
    public bool RequireClientCert { get; set; } = false;

    /// <summary>Optional explicit HTTPS port to bind in addition to ASPNETCORE_URLS (e.g. 5067).</summary>
    public int? HttpsPort { get; set; }
}
