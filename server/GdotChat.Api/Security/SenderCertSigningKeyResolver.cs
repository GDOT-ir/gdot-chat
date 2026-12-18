using System.Security.Cryptography;
using NSec.Cryptography;

namespace GdotChat.Api.Security;

/// <summary>
/// Resolves the dedicated Ed25519 signing key for Round 6 sender certificates
/// (<c>gdot/sender-cert/v1</c>), separate from the KT signing key so each key has one job.
/// Mirrors <see cref="KtSigningKeyResolver"/>.
/// </summary>
public static class SenderCertSigningKeyResolver
{
    public const int SeedBytes = 32;

    public sealed record Result(byte[] Seed, byte[] PublicKey, string Source);

    public static Result Resolve(
        IHostEnvironment env,
        string? configuredKey,
        string? developmentKeyFile = null)
    {
        if (!string.IsNullOrWhiteSpace(configuredKey))
        {
            var seed = ParseSeed(configuredKey);
            return new Result(seed, DerivePublicKey(seed), "config");
        }

        if (env.IsEnvironment("Testing"))
        {
            var seed = RandomNumberGenerator.GetBytes(SeedBytes);
            return new Result(seed, DerivePublicKey(seed), "testing-ephemeral");
        }

        if (env.IsDevelopment())
        {
            var path = string.IsNullOrWhiteSpace(developmentKeyFile)
                ? DefaultDevKeyPath()
                : developmentKeyFile;
            var seed = LoadOrCreateDevKey(path);
            return new Result(seed, DerivePublicKey(seed), $"development-file:{path}");
        }

        throw new InvalidOperationException(
            $"SealedSender:CertSigningKey is required in {env.EnvironmentName}. "
            + "Set SealedSender__CertSigningKey to a base64 32-byte Ed25519 seed (or disable SealedSender:Enabled).");
    }

    public static byte[] ParseSeed(string configured)
    {
        byte[] seed;
        try { seed = Convert.FromBase64String(configured.Trim()); }
        catch (FormatException ex)
        {
            throw new InvalidOperationException("SealedSender:CertSigningKey must be valid base64.", ex);
        }
        if (seed.Length != SeedBytes)
            throw new InvalidOperationException(
                $"SealedSender:CertSigningKey must decode to {SeedBytes} bytes (got {seed.Length}).");
        return seed;
    }

    public static byte[] DerivePublicKey(byte[] seed)
    {
        using var key = Key.Import(SignatureAlgorithm.Ed25519, seed, KeyBlobFormat.RawPrivateKey);
        return key.PublicKey.Export(KeyBlobFormat.RawPublicKey);
    }

    private static string DefaultDevKeyPath()
    {
        var dir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "gdot-chat");
        return Path.Combine(dir, "dev-sender-cert-signing.key");
    }

    private static byte[] LoadOrCreateDevKey(string path)
    {
        if (File.Exists(path))
            return ParseSeed(File.ReadAllText(path));

        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
            Directory.CreateDirectory(dir);

        var seed = RandomNumberGenerator.GetBytes(SeedBytes);
        var b64 = Convert.ToBase64String(seed);
        File.WriteAllText(path, b64);
        if (!OperatingSystem.IsWindows())
        {
            try
            {
                File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
            catch
            {
                // Best effort on filesystems that do not support Unix modes.
            }
        }
        return seed;
    }
}
