using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using GdotChat.Api.Middleware;
using GdotChat.Api.Security;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Hosting;
using Xunit;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class ServerInfoAndTlsTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public ServerInfoAndTlsTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    private sealed record ServerInfoResponse(
        string ServerId,
        string Name,
        string MinClientVersion,
        string KtPublicKey,
        string LoginOrigin,
        List<RotationItem> PinRotations,
        List<string> CaPins);

    private sealed record RotationItem(string Statement, string SignerSpki, string Signature);

    [Fact]
    public async Task GetServerInfo_ReturnsStableServerIdAndMetadata()
    {
        using var client = _factory.CreateClient();
        var res = await client.GetAsync("/v1/server/info");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);

        var body = await res.Content.ReadFromJsonAsync<ServerInfoResponse>();
        Assert.NotNull(body);
        Assert.True(Guid.TryParse(body!.ServerId, out _), $"Expected UUID serverId, got '{body.ServerId}'");
        Assert.False(string.IsNullOrWhiteSpace(body.Name));
        Assert.Equal(ClientVersionGateMiddleware.DefaultMinVersion, body.MinClientVersion);
        Assert.False(string.IsNullOrWhiteSpace(body.KtPublicKey));
        Assert.Equal("gdot-chat", body.LoginOrigin);
        Assert.NotNull(body.PinRotations);
        Assert.NotNull(body.CaPins);

        // Calling again returns the exact same deterministic serverId.
        var body2 = await client.GetFromJsonAsync<ServerInfoResponse>("/v1/server/info");
        Assert.Equal(body.ServerId, body2!.ServerId);
    }

    [Fact]
    public async Task GetServerInfo_IsExemptFrom426_WhileOtherRoutesStillRejectOldClients()
    {
        using var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Remove(ClientVersionGateMiddleware.HeaderName);
        client.DefaultRequestHeaders.Add(ClientVersionGateMiddleware.HeaderName, "0.1.0");

        // Round 5: /v1/server/info and /v1/updates/* stay reachable so outdated clients can self-update.
        var infoRes = await client.GetAsync("/v1/server/info");
        Assert.Equal(HttpStatusCode.OK, infoRes.StatusCode);

        // Other /v1/* routes still enforce 426 Upgrade Required.
        var gatedRes = await client.GetAsync("/v1/kt/public-key");
        Assert.Equal(HttpStatusCode.UpgradeRequired, gatedRes.StatusCode);
    }

    [Fact]
    public async Task GetServerInfo_ServesConfiguredRotationsAndExplicitServerId()
    {
        var tmpFile = Path.Combine(Path.GetTempPath(), $"gdot-rot-{Guid.NewGuid():N}.json");
        try
        {
            await File.WriteAllTextAsync(tmpFile, JsonSerializer.Serialize(new[]
            {
                new { statement = "c3RhdGVtZW50MQ==", signerSpki = "c3BraTE=", signature = "c2lnMQ==" },
            }));

            var expectedId = "11111111-2222-4333-8444-555555555555";
            await using var custom = _factory.WithWebHostBuilder(b =>
            {
                b.UseSetting("Server:ServerId", expectedId);
                b.UseSetting("Server:Name", "Test Intranet Server");
                b.UseSetting("Server:PinRotationsPath", tmpFile);
                b.UseSetting("Server:CaPins:0", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
            });

            using var client = custom.CreateClient();
            var body = await client.GetFromJsonAsync<ServerInfoResponse>("/v1/server/info");
            Assert.NotNull(body);
            Assert.Equal(expectedId, body!.ServerId);
            Assert.Equal("Test Intranet Server", body.Name);
            Assert.Single(body.PinRotations);
            Assert.Equal("c3RhdGVtZW50MQ==", body.PinRotations[0].Statement);
            Assert.Single(body.CaPins);
        }
        finally
        {
            if (File.Exists(tmpFile)) File.Delete(tmpFile);
        }
    }

    [Fact]
    public void KestrelTlsConfigurator_LoadsPemFullchainWithIntermediateAndPfx()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"gdot-tls-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        try
        {
            using var caKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            var caReq = new CertificateRequest("CN=GDOT Test Intermediate CA", caKey, HashAlgorithmName.SHA256);
            caReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
            caReq.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign | X509KeyUsageFlags.CrlSign, true));
            using var caCert = caReq.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(30));

            using var leafKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            var leafReq = new CertificateRequest("CN=localhost", leafKey, HashAlgorithmName.SHA256);
            leafReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, false));
            var serial = RandomNumberGenerator.GetBytes(8);
            using var leafCert = leafReq.Create(caCert, DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(10), serial);
            using var leafWithKey = leafCert.CopyWithPrivateKey(leafKey);

            // 1) PEM fullchain + key
            var fullchainPath = Path.Combine(dir, "fullchain.pem");
            var keyPath = Path.Combine(dir, "privkey.pem");
            File.WriteAllText(fullchainPath, leafCert.ExportCertificatePem() + "\n" + caCert.ExportCertificatePem());
            File.WriteAllText(keyPath, leafKey.ExportPkcs8PrivateKeyPem());

            var pemLoaded = KestrelTlsConfigurator.LoadChain(new TlsOptions
            {
                CertificatePath = fullchainPath,
                KeyPath = keyPath,
            });
            Assert.True(pemLoaded.Leaf.HasPrivateKey);
            Assert.Single(pemLoaded.Intermediates);
            Assert.Equal(caCert.Thumbprint, pemLoaded.Intermediates[0].Thumbprint);
            Assert.NotNull(pemLoaded.Context);

            // 2) PFX bundle containing leaf + intermediate
            var pfxPath = Path.Combine(dir, "server.pfx");
            var col = new X509Certificate2Collection { leafWithKey, caCert };
            File.WriteAllBytes(pfxPath, col.Export(X509ContentType.Pfx, "test-pass")!);

            var pfxLoaded = KestrelTlsConfigurator.LoadChain(new TlsOptions
            {
                CertificatePath = pfxPath,
                CertificatePassword = "test-pass",
            });
            Assert.True(pfxLoaded.Leaf.HasPrivateKey);
            Assert.Single(pfxLoaded.Intermediates);
            Assert.Equal(caCert.Thumbprint, pfxLoaded.Intermediates[0].Thumbprint);

            // 3) Missing file throws FileNotFoundException
            Assert.Throws<FileNotFoundException>(() =>
                KestrelTlsConfigurator.LoadChain(new TlsOptions { CertificatePath = Path.Combine(dir, "missing.pem") }));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }
}
