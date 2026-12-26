using System.Security.Cryptography;
using GdotChat.Api.Services;
using GdotChat.Application.Options;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-88 Option A: startup validation requires valid 32-byte Base64 KtPublicKey on every
/// enabled federation peer outside Development and Testing.
/// </summary>
public sealed class FederationOptionsValidatorSec88Tests
{
    private sealed class FakeEnv(string name) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = name;
        public string ApplicationName { get; set; } = "GdotChat.Tests";
        public string ContentRootPath { get; set; } = AppContext.BaseDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private static string ValidKey() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

    [Theory]
    [InlineData("Production")]
    [InlineData("Staging")]
    [InlineData("PreProd")]
    public void NonDevTesting_MissingKtPublicKey_OnEnabledPeer_Fails(string envName)
    {
        var validator = new FederationOptionsValidator(new FakeEnv(envName));
        var opts = new FederationOptions
        {
            Enabled = true,
            Peers = [new FederationPeerConfig { Domain = "peer.example", BaseUrl = "https://peer.example", PublicKeyBase64 = ValidKey(), KtPublicKey = null, Enabled = true }],
        };
        var res = validator.Validate(null, opts);
        Assert.True(res.Failed);
        Assert.Contains("peer.example", res.FailureMessage);
    }

    [Theory]
    [InlineData("not-base64!!!")]
    [InlineData("AAAA")]
    [InlineData("AAAAAAAAAAAAAAAAAAAAAA==")]
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")]
    public void Production_MalformedOrWrongLengthKtPublicKey_Fails(string badKey)
    {
        var validator = new FederationOptionsValidator(new FakeEnv("Production"));
        var opts = new FederationOptions
        {
            Enabled = true,
            Peers = [new FederationPeerConfig { Domain = "peer.example", BaseUrl = "https://peer.example", PublicKeyBase64 = ValidKey(), KtPublicKey = badKey, Enabled = true }],
        };
        Assert.True(validator.Validate(null, opts).Failed);
    }

    [Fact]
    public void Production_Valid32ByteKtPublicKey_AndDisabledPeerWithoutKey_Passes()
    {
        var validator = new FederationOptionsValidator(new FakeEnv("Production"));
        var opts = new FederationOptions
        {
            Enabled = true,
            Peers =
            [
                new FederationPeerConfig { Domain = "enabled.example", BaseUrl = "https://enabled.example", PublicKeyBase64 = ValidKey(), KtPublicKey = ValidKey(), Enabled = true },
                new FederationPeerConfig { Domain = "disabled.example", BaseUrl = "https://disabled.example", PublicKeyBase64 = ValidKey(), KtPublicKey = null, Enabled = false },
            ],
        };
        Assert.True(validator.Validate(null, opts).Succeeded);
    }

    [Fact]
    public void Production_FederationDisabled_PassesWithoutKeys()
    {
        var validator = new FederationOptionsValidator(new FakeEnv("Production"));
        var opts = new FederationOptions
        {
            Enabled = false,
            Peers = [new FederationPeerConfig { Domain = "peer.example", Enabled = true, KtPublicKey = null }],
        };
        Assert.True(validator.Validate(null, opts).Succeeded);
    }

    [Theory]
    [InlineData("Development")]
    [InlineData("Testing")]
    public void DevAndTesting_StayPermissive_WithoutKtPublicKey(string envName)
    {
        var validator = new FederationOptionsValidator(new FakeEnv(envName));
        var opts = new FederationOptions
        {
            Enabled = true,
            Peers = [new FederationPeerConfig { Domain = "peer.example", BaseUrl = "https://peer.example", PublicKeyBase64 = ValidKey(), KtPublicKey = null, Enabled = true }],
        };
        Assert.True(validator.Validate(null, opts).Succeeded);
    }
}
