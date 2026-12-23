using System.Security.Cryptography;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;

namespace GdotChat.Api.Security;

public sealed record ResolvedFederationKey(byte[]? Seed, string Source, string? KeyFilePath);

/// <summary>
/// Resolves the 32-byte Ed25519 S2S request-signing seed and optional X25519 relay encryption key.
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
            var seed = ParseKey32(options.EffectiveSigningKey.Trim(), "Federation:SigningPrivateKeyBase64");
            return new ResolvedFederationKey(seed, "configuration", null);
        }

        if (!string.IsNullOrWhiteSpace(options.SigningKeyPath))
        {
            var path = options.SigningKeyPath.Trim();
            if (!File.Exists(path))
                throw new InvalidOperationException($"Federation:SigningKeyPath '{path}' does not exist.");
            var text = File.ReadAllText(path).Trim();
            var seed = ParseKey32(text, $"Federation:SigningKeyPath ({path})");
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

    public static IFederationRelayEncryptionKey ResolveRelayEncryptionKey(FederationOptions options, byte[]? signingSeed)
    {
        if (!options.Enabled)
            return new DisabledFederationRelayEncryptionKey();

        if (!string.IsNullOrWhiteSpace(options.Relay.EncryptionPrivateKeyBase64))
        {
            var raw = ParseKey32(options.Relay.EncryptionPrivateKeyBase64.Trim(), "Federation:Relay:EncryptionPrivateKeyBase64");
            return new X25519FederationRelayEncryptionKey(raw);
        }

        if (!string.IsNullOrWhiteSpace(options.Relay.EncryptionKeyPath))
        {
            var path = options.Relay.EncryptionKeyPath.Trim();
            if (!File.Exists(path))
                throw new InvalidOperationException($"Federation:Relay:EncryptionKeyPath '{path}' does not exist.");
            var text = File.ReadAllText(path).Trim();
            var raw = ParseKey32(text, $"Federation:Relay:EncryptionKeyPath ({path})");
            return new X25519FederationRelayEncryptionKey(raw);
        }

        if (signingSeed is not null)
        {
            return X25519FederationRelayEncryptionKey.FromEd25519Seed(signingSeed);
        }

        return new DisabledFederationRelayEncryptionKey();
    }

    private static byte[] ParseKey32(string base64, string sourceName)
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
            throw new InvalidOperationException($"{sourceName} must decode to exactly 32 bytes; got {bytes.Length}.");

        return bytes;
    }
}
