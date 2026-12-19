using System.Security.Cryptography;
using GdotChat.Application.Options;

namespace GdotChat.Api.Security;

public sealed record ResolvedFederationKey(byte[]? Seed, string Source, string? KeyFilePath);

/// <summary>
/// Resolves the 32-byte Ed25519 S2S request-signing seed.
/// Mirrors <see cref="KtSigningKeyResolver"/> / <see cref="SenderCertSigningKeyResolver"/>:
/// - When <c>Federation:Enabled</c> is false, returns null seed (no key generated).
/// - Reads <c>Federation:SigningPrivateKeyBase64</c> (or <c>Federation:SigningKey</c>) or <c>Federation:SigningKeyPath</c>.
/// - Generates an ephemeral key ONLY in Development/Testing when enabled without an explicit key.
/// - Throws in Production if enabled without an explicit key.
/// </summary>
public static class FederationSigningKeyResolver
{
    public static ResolvedFederationKey Resolve(IHostEnvironment env, FederationOptions options)
    {
        if (!options.Enabled)
            return new ResolvedFederationKey(null, "disabled", null);

        if (!string.IsNullOrWhiteSpace(options.EffectiveSigningKey))
        {
            var seed = ParseSeed(options.EffectiveSigningKey.Trim(), "Federation:SigningPrivateKeyBase64");
            return new ResolvedFederationKey(seed, "configuration", null);
        }

        if (!string.IsNullOrWhiteSpace(options.SigningKeyPath))
        {
            var path = options.SigningKeyPath.Trim();
            if (!File.Exists(path))
                throw new InvalidOperationException($"Federation:SigningKeyPath '{path}' does not exist.");
            var text = File.ReadAllText(path).Trim();
            var seed = ParseSeed(text, $"Federation:SigningKeyPath ({path})");
            return new ResolvedFederationKey(seed, "key-file", path);
        }

        if (env.IsDevelopment() || env.IsEnvironment("Testing"))
        {
            var ephemeral = RandomNumberGenerator.GetBytes(32);
            return new ResolvedFederationKey(ephemeral, "ephemeral-dev", null);
        }

        throw new InvalidOperationException(
            "Federation is enabled but no signing key was provided. Set Federation__SigningPrivateKeyBase64 or Federation__SigningKeyPath outside git.");
    }

    private static byte[] ParseSeed(string base64, string sourceName)
    {
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(base64);
        }
        catch (FormatException ex)
        {
            throw new InvalidOperationException($"{sourceName} is not valid Base64.", ex);
        }

        if (bytes.Length != 32)
            throw new InvalidOperationException($"{sourceName} must decode to exactly 32 bytes (Ed25519 seed); got {bytes.Length}.");

        return bytes;
    }
}
