using System.Security.Cryptography;
using System.Text;

namespace GdotChat.Api.Security;

public enum JwtSigningKeySource
{
    /// <summary>Jwt:SigningKey from env / user-secrets / config.</summary>
    Configured,
    /// <summary>Development: per-machine key read from the local key file.</summary>
    DevelopmentKeyFile,
    /// <summary>Development: key generated on this run and written to the local key file.</summary>
    DevelopmentGenerated,
    /// <summary>Testing only: random in-process key (tokens die with the process).</summary>
    TestingEphemeral,
}

public sealed record JwtSigningKeyResolution(string Key, JwtSigningKeySource Source, string? KeyFilePath);

/// <summary>
/// SEC-02 key rules. There is no hard-coded key anywhere.
/// <list type="bullet">
/// <item>Jwt:SigningKey set (≥32 chars) → used in every environment. Set but shorter → refuse to start.</item>
/// <item>Development, unset, every bind address is loopback → per-machine random 64-byte key, created on first
///   run in a 0600 file outside the repo (Jwt:DevelopmentKeyFile, default
///   &lt;LocalApplicationData&gt;/gdot-chat/dev-jwt-signing-key).</item>
/// <item>Development, unset, any non-loopback bind (0.0.0.0, LAN IP, *) → refuse to start: a network-reachable
///   server must use an explicitly configured key.</item>
/// <item>Testing, unset → random in-process key.</item>
/// <item>Anything else (Staging, Production), unset → refuse to start.</item>
/// </list>
/// </summary>
public static class JwtSigningKeyResolver
{
    public const int MinLength = 32;
    public const int GeneratedKeyBytes = 64;

    public static string DefaultDevelopmentKeyFile() =>
        Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create),
            "gdot-chat",
            "dev-jwt-signing-key");

    public static JwtSigningKeyResolution Resolve(
        IHostEnvironment env,
        string? configuredKey,
        IReadOnlyList<string> bindUrls,
        string? developmentKeyFile = null)
    {
        var key = configuredKey?.Trim() ?? "";
        if (key.Length >= MinLength)
            return new JwtSigningKeyResolution(key, JwtSigningKeySource.Configured, null);

        if (key.Length > 0)
            throw new InvalidOperationException(
                $"Jwt:SigningKey is set but shorter than {MinLength} characters. Use a longer random key "
                + "(e.g. `openssl rand -base64 64`).");

        if (env.IsEnvironment("Testing"))
        {
            return new JwtSigningKeyResolution(
                Convert.ToBase64String(RandomNumberGenerator.GetBytes(GeneratedKeyBytes)),
                JwtSigningKeySource.TestingEphemeral,
                null);
        }

        if (env.IsDevelopment())
        {
            var exposed = BindAddresses.NonLoopback(bindUrls);
            if (exposed.Count > 0)
            {
                throw new InvalidOperationException(
                    "Refusing to start: Development is bound to a non-loopback address ("
                    + string.Join(", ", exposed)
                    + ") but Jwt:SigningKey is not configured. A network-reachable server needs an explicit key: "
                    + "`dotnet user-secrets set Jwt:SigningKey \"$(openssl rand -base64 64)\"` in server/GdotChat.Api, "
                    + "or bind to localhost only (the per-machine generated dev key is used there). "
                    + "For the phone/tunnel use the Staging profile. See server/README.md.");
            }

            var path = string.IsNullOrWhiteSpace(developmentKeyFile)
                ? DefaultDevelopmentKeyFile()
                : developmentKeyFile.Trim();
            return LoadOrCreateDevelopmentKey(path);
        }

        throw new InvalidOperationException(
            $"Jwt:SigningKey is missing (environment '{env.EnvironmentName}'). Set env Jwt__SigningKey or "
            + "user-secrets (Staging profile loads user-secrets). Minimum "
            + MinLength + " characters. See server/README.md.");
    }

    /// <summary>
    /// SEC-20: validates the optional previous signing key used during a rotation grace window.
    /// Returns null when unset/blank. A configured previous key must be at least <see cref="MinLength"/>
    /// characters (same rule as Jwt:SigningKey); in Production it must also not be a template placeholder
    /// (e.g. CHANGE_ME...). Otherwise startup fails fast so a weak grace key can never be trusted.
    /// </summary>
    public static string? ResolvePrevious(IHostEnvironment env, string? configuredPreviousKey)
    {
        var key = configuredPreviousKey?.Trim() ?? "";
        if (key.Length == 0)
            return null;

        if (key.Length < MinLength)
            throw new InvalidOperationException(
                $"Jwt:PreviousSigningKey is set but shorter than {MinLength} characters. Use the previous "
                + "strong random key, or leave Jwt:PreviousSigningKey empty.");

        if (env.IsProduction() && IsPlaceholder(key))
            throw new InvalidOperationException(
                "Jwt:PreviousSigningKey is a template placeholder. Set the real previous signing key, or "
                + "leave Jwt:PreviousSigningKey / JWT_PREVIOUS_SIGNING_KEY empty.");

        return key;
    }

    /// <summary>
    /// SEC-64: validates optional Jwt:RefreshProtectorKey. Returns null when unset/blank so
    /// RefreshSuccessorProtector derives a domain-separated key from Jwt:SigningKey via HKDF-SHA256.
    /// </summary>
    public static string? ResolveRefreshProtectorKey(IHostEnvironment env, string? configuredKey)
    {
        var key = configuredKey?.Trim() ?? "";
        if (key.Length == 0)
            return null;

        if (key.Length < MinLength)
            throw new InvalidOperationException(
                $"Jwt:RefreshProtectorKey is set but shorter than {MinLength} characters. Use a "
                + "strong random key, or leave Jwt:RefreshProtectorKey empty.");

        if (env.IsProduction() && IsPlaceholder(key))
            throw new InvalidOperationException(
                "Jwt:RefreshProtectorKey is a template placeholder. Set a real random key, or "
                + "leave Jwt:RefreshProtectorKey empty.");

        return key;
    }

    internal static bool IsPlaceholder(string key) =>
        key.Contains("CHANGE_ME", StringComparison.OrdinalIgnoreCase)
        || key.Contains("CHANGEME", StringComparison.OrdinalIgnoreCase)
        || key.Contains("PLACEHOLDER", StringComparison.OrdinalIgnoreCase)
        || key.Contains("REPLACE_ME", StringComparison.OrdinalIgnoreCase);

    internal static JwtSigningKeyResolution LoadOrCreateDevelopmentKey(string path)
    {
        if (File.Exists(path))
        {
            var existing = File.ReadAllText(path).Trim();
            if (existing.Length >= MinLength)
                return new JwtSigningKeyResolution(existing, JwtSigningKeySource.DevelopmentKeyFile, path);
            // Corrupt / truncated file: replace it below.
        }

        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
            if (!OperatingSystem.IsWindows())
                File.SetUnixFileMode(dir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }

        var generated = Convert.ToBase64String(RandomNumberGenerator.GetBytes(GeneratedKeyBytes));
        var tmp = path + ".tmp-" + Guid.NewGuid().ToString("N");
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using (var fs = new FileStream(tmp, options))
        {
            var bytes = Encoding.UTF8.GetBytes(generated);
            fs.Write(bytes);
            fs.Flush(true);
        }

        var replaceCorrupt = File.Exists(path);
        try
        {
            // Another process may create it meanwhile: keep the first valid one.
            File.Move(tmp, path, overwrite: replaceCorrupt);
        }
        catch (IOException) when (File.Exists(path))
        {
            File.Delete(tmp);
            var winner = File.ReadAllText(path).Trim();
            if (winner.Length < MinLength)
                throw;
            return new JwtSigningKeyResolution(winner, JwtSigningKeySource.DevelopmentKeyFile, path);
        }

        return new JwtSigningKeyResolution(generated, JwtSigningKeySource.DevelopmentGenerated, path);
    }
}
