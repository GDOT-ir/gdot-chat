using GdotChat.Api.Security;
using GdotChat.Application.Transparency;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

namespace GdotChat.Tests.Transparency;

/// <summary>KT key rules: configured wins; Dev file; Testing random; else fail fast (always required since step 11).</summary>
public sealed class KtSigningKeyResolverTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "gdot-kttest-" + Guid.NewGuid().ToString("N"));
    private string KeyFile => Path.Combine(_dir, "nested", "dev-kt-signing-key");
    private static readonly string Seed = Convert.ToBase64String(Enumerable.Range(0, 32).Select(i => (byte)i).ToArray());

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private sealed class Env(string name) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = name;
        public string ApplicationName { get; set; } = "GdotChat.Api";
        public string ContentRootPath { get; set; } = "/";
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    [Theory]
    [InlineData("Production")]
    [InlineData("Staging")]
    [InlineData("Development")]
    [InlineData("Testing")]
    public void ConfiguredKey_Wins(string env)
    {
        var r = KtSigningKeyResolver.Resolve(new Env(env), " " + Seed + " ", KeyFile);
        Assert.Equal(KtSigningKeySource.Configured, r.Source);
        Assert.Equal(Convert.FromBase64String(Seed), r.Seed);
        using var signer = new Ed25519KtSigner(r.Seed!);
        Assert.Equal(32, signer.PublicKey.Length);
    }

    [Theory]
    [InlineData("Production")]
    [InlineData("Staging")]
    public void Missing_OutsideDevAndTesting_FailsFast(string env)
    {
        var e = Assert.Throws<InvalidOperationException>(() => KtSigningKeyResolver.Resolve(new Env(env), null, KeyFile));
        Assert.Contains("Kt:SigningKey", e.Message);
    }

    [Theory]
    [InlineData("not-base64!!")]
    [InlineData("AAEC")] // 3 bytes
    public void Malformed_FailsFast(string value)
    {
        Assert.Throws<InvalidOperationException>(() => KtSigningKeyResolver.Resolve(new Env("Production"), value, KeyFile));
    }

    [Fact]
    public void Testing_IsEphemeral()
    {
        var a = KtSigningKeyResolver.Resolve(new Env("Testing"), null, KeyFile);
        var b = KtSigningKeyResolver.Resolve(new Env("Testing"), null, KeyFile);
        Assert.Equal(KtSigningKeySource.TestingEphemeral, a.Source);
        Assert.NotEqual(a.Seed, b.Seed);
        Assert.False(File.Exists(KeyFile));
    }

    [Fact]
    public void Development_CreatesThenReusesPerMachineFile()
    {
        var a = KtSigningKeyResolver.Resolve(new Env("Development"), null, KeyFile);
        var b = KtSigningKeyResolver.Resolve(new Env("Development"), null, KeyFile);
        Assert.Equal(KtSigningKeySource.DevelopmentKeyFile, a.Source);
        Assert.Equal(a.Seed, b.Seed);
        Assert.True(File.Exists(KeyFile));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(KeyFile));
    }
}
