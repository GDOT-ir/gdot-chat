using GdotChat.Api.Security;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

namespace GdotChat.Tests.Integration;

/// <summary>SEC-02 unit rules: key sources per environment and bind-address detection.</summary>
public sealed class JwtSigningKeyResolverTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "gdot-keytest-" + Guid.NewGuid().ToString("N"));
    private string KeyFile => Path.Combine(_dir, "nested", "dev-jwt-signing-key");

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private sealed class Env : IHostEnvironment
    {
        public Env(string name) => EnvironmentName = name;
        public string EnvironmentName { get; set; }
        public string ApplicationName { get; set; } = "GdotChat.Api";
        public string ContentRootPath { get; set; } = "/";
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private static readonly string[] Loopback = ["http://localhost:5066", "https://127.0.0.1:5067", "http://[::1]:5000"];
    private const string RealKey = "a-configured-signing-key-that-is-long-enough-123";

    [Theory]
    [InlineData("Development")]
    [InlineData("Staging")]
    [InlineData("Production")]
    [InlineData("Testing")]
    public void ConfiguredKey_IsUsed_InEveryEnvironment_EvenOnNonLoopback(string env)
    {
        var r = JwtSigningKeyResolver.Resolve(new Env(env), "  " + RealKey + "  ", ["http://0.0.0.0:5066"], KeyFile);
        Assert.Equal(JwtSigningKeySource.Configured, r.Source);
        Assert.Equal(RealKey, r.Key);
        Assert.False(File.Exists(KeyFile));
    }

    [Theory]
    [InlineData("Development")]
    [InlineData("Staging")]
    [InlineData("Testing")]
    public void ShortConfiguredKey_Refuses(string env)
    {
        var e = Assert.Throws<InvalidOperationException>(() =>
            JwtSigningKeyResolver.Resolve(new Env(env), "too-short", Loopback, KeyFile));
        Assert.Contains("shorter than 32", e.Message);
    }

    [Fact]
    public void Development_Loopback_NoKey_GeneratesPerMachineKeyOnce_AndReusesIt()
    {
        var first = JwtSigningKeyResolver.Resolve(new Env("Development"), "", Loopback, KeyFile);
        Assert.Equal(JwtSigningKeySource.DevelopmentGenerated, first.Source);
        Assert.Equal(KeyFile, first.KeyFilePath);
        Assert.Equal(64, Convert.FromBase64String(first.Key).Length);
        Assert.Equal(first.Key, File.ReadAllText(KeyFile).Trim());
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(KeyFile));
        }

        var second = JwtSigningKeyResolver.Resolve(new Env("Development"), null, Loopback, KeyFile);
        Assert.Equal(JwtSigningKeySource.DevelopmentKeyFile, second.Source);
        Assert.Equal(first.Key, second.Key);
    }

    [Fact]
    public void Development_GeneratedKeys_DifferPerMachine()
    {
        var a = JwtSigningKeyResolver.Resolve(new Env("Development"), "", Loopback, Path.Combine(_dir, "a"));
        var b = JwtSigningKeyResolver.Resolve(new Env("Development"), "", Loopback, Path.Combine(_dir, "b"));
        Assert.NotEqual(a.Key, b.Key);
    }

    [Fact]
    public void Development_CorruptKeyFile_IsReplaced()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(KeyFile)!);
        File.WriteAllText(KeyFile, "short");
        var r = JwtSigningKeyResolver.Resolve(new Env("Development"), "", Loopback, KeyFile);
        Assert.Equal(JwtSigningKeySource.DevelopmentGenerated, r.Source);
        Assert.Equal(r.Key, File.ReadAllText(KeyFile).Trim());
    }

    [Theory]
    [InlineData("http://0.0.0.0:5066")]
    [InlineData("https://0.0.0.0:5067;http://localhost:5066")]
    [InlineData("http://192.168.1.20:5066")]
    [InlineData("http://*:5066")]
    [InlineData("http://+:5066")]
    [InlineData("http://[::]:5066")]
    [InlineData("http://my-mac.local:5066")]
    public void Development_NonLoopbackBind_NoKey_Refuses_AndWritesNothing(string urls)
    {
        var e = Assert.Throws<InvalidOperationException>(() =>
            JwtSigningKeyResolver.Resolve(new Env("Development"), "", urls.Split(';'), KeyFile));
        Assert.Contains("non-loopback", e.Message);
        Assert.False(File.Exists(KeyFile));
    }

    [Theory]
    [InlineData("Staging")]
    [InlineData("Production")]
    public void NonDevelopment_NoKey_Refuses_EvenOnLoopback(string env)
    {
        var e = Assert.Throws<InvalidOperationException>(() =>
            JwtSigningKeyResolver.Resolve(new Env(env), "", Loopback, KeyFile));
        Assert.Contains("Jwt:SigningKey is missing", e.Message);
        Assert.False(File.Exists(KeyFile));
    }

    [Fact]
    public void Testing_NoKey_UsesRandomInProcessKey_NotPersisted()
    {
        var a = JwtSigningKeyResolver.Resolve(new Env("Testing"), "", ["http://0.0.0.0:1"], KeyFile);
        var b = JwtSigningKeyResolver.Resolve(new Env("Testing"), "", ["http://0.0.0.0:1"], KeyFile);
        Assert.Equal(JwtSigningKeySource.TestingEphemeral, a.Source);
        Assert.NotEqual(a.Key, b.Key);
        Assert.True(a.Key.Length >= 32);
        Assert.False(File.Exists(KeyFile));
    }

    [Fact]
    public void BindAddresses_ReadsUrls_Ports_AndKestrelEndpoints()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["urls"] = "http://localhost:1;https://127.0.0.1:2",
            ["http_ports"] = "8080",
            ["Kestrel:Endpoints:Lan:Url"] = "http://10.0.0.5:3",
        }).Build();
        var urls = BindAddresses.FromConfiguration(config);
        Assert.Equal(["http://localhost:1", "https://127.0.0.1:2", "http://*:8080", "http://10.0.0.5:3"], urls);
        Assert.Equal(["http://*:8080", "http://10.0.0.5:3"], BindAddresses.NonLoopback(urls));
    }

    [Fact]
    public void BindAddresses_Default_IsKestrelLocalhost()
    {
        var urls = BindAddresses.FromConfiguration(new ConfigurationBuilder().Build());
        Assert.Equal([BindAddresses.KestrelDefault], urls);
        Assert.Empty(BindAddresses.NonLoopback(urls));
    }

    [Fact]
    public void RepoNoLongerContainsAHardCodedDevKey()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "GdotChat.Api", "Program.cs")))
            root = root.Parent;
        Assert.NotNull(root);
        var program = File.ReadAllText(Path.Combine(root.FullName, "GdotChat.Api", "Program.cs"));
        Assert.DoesNotContain("dev-only-ephemeral-signing-key", program);
        Assert.DoesNotContain("testing-signing-key-min-32-characters-long", program);
        var devSettings = File.ReadAllText(Path.Combine(root.FullName, "GdotChat.Api", "appsettings.Development.json"));
        Assert.DoesNotContain("UseEphemeralDevelopmentSigningKey", devSettings);
    }
}
