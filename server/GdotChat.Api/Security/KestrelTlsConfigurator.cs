using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.AspNetCore.Server.Kestrel.Https;

namespace GdotChat.Api.Security;

/// <summary>
/// Loads a server TLS certificate + intermediate chain from PEM or PFX and configures Kestrel so
/// the full chain (leaf + intermediate) is always served during TLS handshakes for SPKI pinning.
/// </summary>
public static class KestrelTlsConfigurator
{
    public sealed record LoadedCertificateChain(
        X509Certificate2 Leaf,
        X509Certificate2Collection Intermediates,
        SslStreamCertificateContext Context);

    public static LoadedCertificateChain LoadChain(TlsOptions tls)
    {
        if (string.IsNullOrWhiteSpace(tls.CertificatePath))
            throw new InvalidOperationException("Tls:CertificatePath is required.");

        if (!File.Exists(tls.CertificatePath))
            throw new FileNotFoundException($"TLS certificate file not found: {tls.CertificatePath}", tls.CertificatePath);

        var ext = Path.GetExtension(tls.CertificatePath).ToLowerInvariant();
        if (ext is ".pfx" or ".p12")
        {
            var col = new X509Certificate2Collection();
            col.Import(
                tls.CertificatePath,
                tls.CertificatePassword,
                OperatingSystem.IsMacOS()
                    ? X509KeyStorageFlags.Exportable
                    : X509KeyStorageFlags.EphemeralKeySet | X509KeyStorageFlags.Exportable);

            var leaf = col.Cast<X509Certificate2>().FirstOrDefault(c => c.HasPrivateKey)
                ?? throw new InvalidOperationException("PFX bundle contains no certificate with a private key.");
            var intermediates = new X509Certificate2Collection();
            foreach (var cert in col)
            {
                if (!ReferenceEquals(cert, leaf))
                    intermediates.Add(cert);
            }
            var ctx = SslStreamCertificateContext.Create(leaf, intermediates, offline: true);
            return new LoadedCertificateChain(leaf, intermediates, ctx);
        }
        else
        {
            var keyPath = string.IsNullOrWhiteSpace(tls.KeyPath) ? tls.CertificatePath : tls.KeyPath;
            if (!File.Exists(keyPath))
                throw new FileNotFoundException($"TLS private key file not found: {keyPath}", keyPath);

            var leaf = X509Certificate2.CreateFromPemFile(tls.CertificatePath, keyPath);
            var all = new X509Certificate2Collection();
            all.ImportFromPemFile(tls.CertificatePath);
            var intermediates = new X509Certificate2Collection();
            foreach (var cert in all)
            {
                if (!string.Equals(cert.Thumbprint, leaf.Thumbprint, StringComparison.OrdinalIgnoreCase))
                    intermediates.Add(cert);
            }
            var ctx = SslStreamCertificateContext.Create(leaf, intermediates, offline: true);
            return new LoadedCertificateChain(leaf, intermediates, ctx);
        }
    }

    public static void Configure(KestrelServerOptions kestrel, TlsOptions? tls)
    {
        if (tls is null || string.IsNullOrWhiteSpace(tls.CertificatePath))
            return;

        var loaded = LoadChain(tls);
        void ApplyHttps(HttpsConnectionAdapterOptions https)
        {
            https.ServerCertificate = loaded.Leaf;
            https.ServerCertificateChain = loaded.Intermediates;
            https.ClientCertificateMode = tls.RequireClientCert
                ? ClientCertificateMode.RequireCertificate
                : ClientCertificateMode.NoCertificate;
        }

        kestrel.ConfigureHttpsDefaults(ApplyHttps);
        if (tls.HttpsPort is int port && port is >= 1 and <= 65535)
        {
            kestrel.ListenAnyIP(port, listen => listen.UseHttps(ApplyHttps));
        }
    }
}
