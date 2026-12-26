using System.IdentityModel.Tokens.Jwt;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Security;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Security;

public sealed class Sec64RefreshKeyAndJtiTests
{
    private const string SigningKey = "fixture-signing-key-with-plenty-of-entropy-123456";
    private const string DedicatedKey = "fixture-dedicated-refresh-protector-key-987654321";

    private static AuthResultDto SampleAuth() => new(
        "access-tok",
        "refresh-tok",
        Guid.NewGuid(),
        Guid.NewGuid(),
        DateTimeOffset.UtcNow.AddMinutes(10),
        "notify-tok",
        DateTimeOffset.UtcNow.AddDays(30));

    [Fact]
    public void DeriveKey_UsesHkdfSha256_AndSeparatesFromSigningKeyAndOtherPurposes()
    {
        var derived = RefreshSuccessorProtector.DeriveKey(SigningKey);
        var legacySha256 = SHA256.HashData(Encoding.UTF8.GetBytes("gdot-refresh-successor-v1:" + SigningKey));
        var otherPurpose = RefreshSuccessorProtector.DeriveKeyWithInfo(SigningKey, "gdot/other-purpose/v1");

        Assert.Equal(32, derived.Length);
        Assert.NotEqual(legacySha256, derived);
        Assert.NotEqual(otherPurpose, derived);
    }

    [Fact]
    public void ProtectUnprotect_RoundTrips_AndRejectsWrongOrDedicatedMismatchKey()
    {
        var derivedProtector = new RefreshSuccessorProtector(Options.Create(new JwtOptions
        {
            SigningKey = SigningKey,
        }));
        var dedicatedProtector = new RefreshSuccessorProtector(Options.Create(new JwtOptions
        {
            SigningKey = SigningKey,
            RefreshProtectorKey = DedicatedKey,
        }));
        var wrongProtector = new RefreshSuccessorProtector(Options.Create(new JwtOptions
        {
            SigningKey = "different-fixture-signing-key-with-enough-length!!",
        }));

        var sample = SampleAuth();

        var ctDerived = derivedProtector.Protect(sample);
        Assert.Equal(sample.AccessToken, derivedProtector.Unprotect(ctDerived).AccessToken);
        Assert.Equal(sample.UserId, derivedProtector.Unprotect(ctDerived).UserId);
        Assert.ThrowsAny<CryptographicException>(() => wrongProtector.Unprotect(ctDerived));
        Assert.ThrowsAny<CryptographicException>(() => dedicatedProtector.Unprotect(ctDerived));

        var ctDedicated = dedicatedProtector.Protect(sample);
        Assert.Equal(sample.RefreshToken, dedicatedProtector.Unprotect(ctDedicated).RefreshToken);
        Assert.ThrowsAny<CryptographicException>(() => derivedProtector.Unprotect(ctDedicated));
    }

    [Fact]
    public void RefreshProtectorKey_ValidationRejectsShortOrPlaceholderKeys()
    {
        Assert.Throws<InvalidOperationException>(() =>
            new RefreshSuccessorProtector(Options.Create(new JwtOptions
            {
                SigningKey = SigningKey,
                RefreshProtectorKey = "too-short",
            })));

        var prodEnv = new FakeEnv("Production");
        Assert.Null(JwtSigningKeyResolver.ResolveRefreshProtectorKey(prodEnv, null));
        Assert.Null(JwtSigningKeyResolver.ResolveRefreshProtectorKey(prodEnv, "   "));
        Assert.Throws<InvalidOperationException>(() =>
            JwtSigningKeyResolver.ResolveRefreshProtectorKey(prodEnv, "short-key"));
        Assert.Throws<InvalidOperationException>(() =>
            JwtSigningKeyResolver.ResolveRefreshProtectorKey(prodEnv, "CHANGE_ME_replace_with_a_real_secret_key_value"));
        Assert.Equal(DedicatedKey, JwtSigningKeyResolver.ResolveRefreshProtectorKey(prodEnv, DedicatedKey));
    }

    [Fact]
    public void JwtTokens_AccessAndNotifyIncludeUniqueGuidNJti_AndValidateCleanly()
    {
        var svc = new JwtTokenService(Options.Create(new JwtOptions
        {
            SigningKey = SigningKey,
            Issuer = "gdot-test",
            Audience = "gdot-test-client",
            AccessTokenMinutes = 10,
            NotifyTokenDays = 30,
        }));
        var user = new User { Id = Guid.NewGuid(), Username = "alice" };
        var device = new Device { Id = Guid.NewGuid(), UserId = user.Id };

        var access1 = svc.CreateAccessToken(user, device);
        var access2 = svc.CreateAccessToken(user, device);
        var notify1 = svc.CreateNotifyToken(user, device);
        var notify2 = svc.CreateNotifyToken(user, device);

        var handler = new JwtSecurityTokenHandler();
        var jtis = new[] { access1, access2, notify1, notify2 }
            .Select(t => handler.ReadJwtToken(t).Id)
            .ToList();

        Assert.All(jtis, jti => Assert.True(Guid.TryParseExact(jti, "N", out _), $"Expected Guid 'N' jti, got '{jti}'"));
        Assert.Equal(4, jtis.Distinct(StringComparer.Ordinal).Count());

        // Validation must accept access tokens carrying jti.
        var principal = svc.ValidateAccessToken(access1);
        Assert.Equal(jtis[0], principal.FindFirst(JwtRegisteredClaimNames.Jti)?.Value);
    }

    private sealed class FakeEnv(string environmentName) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = environmentName;
        public string ApplicationName { get; set; } = "GdotChat.Tests";
        public string ContentRootPath { get; set; } = AppContext.BaseDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }
}
