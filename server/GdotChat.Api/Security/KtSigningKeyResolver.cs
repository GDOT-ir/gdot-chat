using System.Security.Cryptography;
using GdotChat.Application.Transparency;

namespace GdotChat.Api.Security;

public enum KtSigningKeySource
{
    /// <summary>Kt:SigningKey from env / user-secrets / config.</summary>
    Configured,
    /// <summary>Development: per-machine key from (or generated into) the local key file outside the repo.</summary>
    DevelopmentKeyFile,
    /// <summary>Testing only: random in-process key.</summary>
    TestingEphemeral,
}

public sealed record KtSigningKeyResolution(byte[] Seed, KtSigningKeySource Source, string? KeyFilePath);

/// <summary>
/// KT tree-head signing key (Phase 1 step 5), same rules as <see cref="JwtSigningKeyResolver"/>:
/// Kt:SigningKey (base64 32-byte Ed25519 seed) wins everywhere; Development falls back to a per-machine
/// file (default &lt;LocalApplicationData&gt;/gdot-chat/dev-kt-signing-key, 0600); Testing to a random key;
/// anything else refuses to start.
/// </summary>
public static class KtSigningKeyResolver
{
    public static string DefaultDevelopmentKeyFile() =>
        Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create),
            "gdot-chat",
            "dev-kt-signing-key");

    public static KtSigningKeyResolution Resolve(IHostEnvironment env, string? configured, string? developmentKeyFile = null)
    {

        var value = configured?.Trim() ?? "";
        if (value.Length > 0)
            return new KtSigningKeyResolution(ParseSeed(value, "Kt:SigningKey"), KtSigningKeySource.Configured, null);

        if (env.IsEnvironment("Testing"))
            return new KtSigningKeyResolution(RandomNumberGenerator.GetBytes(32), KtSigningKeySource.TestingEphemeral, null);

        if (env.IsDevelopment())
        {
            var path = string.IsNullOrWhiteSpace(developmentKeyFile) ? DefaultDevelopmentKeyFile() : developmentKeyFile.Trim();
            return new KtSigningKeyResolution(LoadOrCreate(path), KtSigningKeySource.DevelopmentKeyFile, path);
        }

        throw new InvalidOperationException(
            $"Kt:SigningKey is missing (environment '{env.EnvironmentName}'). "
            + "Set env Kt__SigningKey or user-secrets to a base64 32-byte Ed25519 seed "
            + "(e.g. `openssl rand -base64 32`) and pin its public key in the app (lib/config.ts).");
    }

    private static byte[] ParseSeed(string b64, string what)
    {
        byte[] seed;
        try { seed = Convert.FromBase64String(b64); }
        catch (FormatException) { throw new InvalidOperationException($"{what} must be base64."); }
        if (seed.Length != 32) throw new InvalidOperationException($"{what} must decode to exactly 32 bytes.");
        return seed;
    }

    private static byte[] LoadOrCreate(string path)
    {
        if (File.Exists(path))
        {
            try { return ParseSeed(File.ReadAllText(path).Trim(), path); }
            catch (InvalidOperationException) { /* corrupt: replace below */ }
        }
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
            if (!OperatingSystem.IsWindows())
                File.SetUnixFileMode(dir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        var seed = RandomNumberGenerator.GetBytes(32);
        var options = new FileStreamOptions { Mode = FileMode.Create, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using (var fs = new FileStream(path, options))
        using (var w = new StreamWriter(fs))
            w.Write(Convert.ToBase64String(seed));
        return seed;
    }
}
