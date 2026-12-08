using System.Text.RegularExpressions;

namespace GdotChat.Application.Identity;

/// <summary>
/// Step 11 username whitelist (mirrored in lib/auth/username.ts): after trim + lower-case, 3–32
/// characters of a–z, 0–9 and underscore, starting with a letter. No look-alike Unicode, no spaces.
/// </summary>
public static partial class UsernameRules
{
    public const int MinLength = 3;
    public const int MaxLength = 32;

    [GeneratedRegex("^[a-z][a-z0-9_]{2,31}$", RegexOptions.CultureInvariant)]
    private static partial Regex Pattern();

    public static string Normalize(string? username) => (username ?? "").Trim().ToLowerInvariant();

    public static bool IsValid(string normalized) => Pattern().IsMatch(normalized);
}
