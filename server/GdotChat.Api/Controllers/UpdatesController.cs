using GdotChat.Api.Security;
using System.Text.RegularExpressions;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;
using Microsoft.Net.Http.Headers;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Round 5 / PERF-08: self-hosted signed APK update distribution.
/// Serves offline-signed <c>gdot/apk-update/v1</c> manifests and universal or per-ABI APK binaries
/// from the configured <c>Updates:Directory</c>. Exempt from the 426 minimum-version gate so
/// outdated clients can update.
/// </summary>
[AllowAnonymous]
[ApiController]
[Route("v1/updates")]
public sealed partial class UpdatesController : ControllerBase
{
    private const string ApkContentType = "application/vnd.android.package-archive";

    /// <summary>
    /// Strict ABI allowlist for per-ABI split APK downloads (prevents path traversal).
    /// </summary>
    private static readonly HashSet<string> AllowedAbis = new(StringComparer.Ordinal)
    {
        "arm64-v8a",
        "armeabi-v7a",
        "x86_64",
        "x86",
        "universal",
    };

    private readonly UpdatesOptions _options;

    public UpdatesController(IOptions<UpdatesOptions> options)
    {
        _options = options.Value;
    }

    [GeneratedRegex("^[a-z0-9_-]{1,32}$", RegexOptions.CultureInvariant)]
    private static partial Regex ChannelPattern();

    [EnableRateLimiting("updates-manifest")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Public signed APK update manifest.")]
    [HttpGet("manifest")]
    public async Task<IActionResult> GetManifest([FromQuery] string? channel = null, CancellationToken ct = default)
    {
        var root = ResolveUpdatesDirectory();
        if (root is null)
            return NotFound(new { error = "UPDATES_NOT_CONFIGURED" });

        var effectiveChannel = string.IsNullOrWhiteSpace(channel)
            ? (_options.DefaultChannel ?? "stable").Trim().ToLowerInvariant()
            : channel.Trim().ToLowerInvariant();

        if (!ChannelPattern().IsMatch(effectiveChannel))
            return BadRequest(new { error = "INVALID_CHANNEL" });

        var channelPath = Path.GetFullPath(Path.Combine(root, $"manifest.{effectiveChannel}.json"));
        var fallbackPath = effectiveChannel == "stable"
            ? Path.GetFullPath(Path.Combine(root, "manifest.json"))
            : null;

        string? selectedPath = null;
        if (IsInsideRoot(root, channelPath) && System.IO.File.Exists(channelPath))
            selectedPath = channelPath;
        else if (fallbackPath is not null && IsInsideRoot(root, fallbackPath) && System.IO.File.Exists(fallbackPath))
            selectedPath = fallbackPath;

        if (selectedPath is null)
            return NotFound(new { error = "MANIFEST_NOT_FOUND" });

        var json = await System.IO.File.ReadAllTextAsync(selectedPath, ct);
        Response.Headers.CacheControl = "no-store";
        return Content(json, "application/json");
    }

    [EnableRateLimiting("updates-apk")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Public signed APK download.")]
    [HttpGet("apk/{versionCode}")]
    public IActionResult GetApk([FromRoute] string versionCode)
    {
        if (!int.TryParse(versionCode, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var parsed)
            || parsed <= 0)
        {
            return BadRequest(new { error = "INVALID_VERSION_CODE" });
        }

        var root = ResolveUpdatesDirectory();
        if (root is null)
            return NotFound(new { error = "UPDATES_NOT_CONFIGURED" });

        var candidates = new[]
        {
            Path.GetFullPath(Path.Combine(root, $"gdot-chat-{parsed}.apk")),
            Path.GetFullPath(Path.Combine(root, $"{parsed}.apk")),
        };

        string? apkPath = FindExistingInsideRoot(root, candidates);
        if (apkPath is null)
            return NotFound(new { error = "APK_NOT_FOUND" });

        var info = new FileInfo(apkPath);
        var etag = new EntityTagHeaderValue($"\"v{parsed}-{info.Length}-{info.LastWriteTimeUtc.Ticks}\"");
        return PhysicalFile(apkPath, ApkContentType, $"gdot-chat-{parsed}.apk", info.LastWriteTimeUtc, etag, enableRangeProcessing: true);
    }

    [EnableRateLimiting("updates-apk")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Public signed ABI APK download.")]
    [HttpGet("apk/{versionCode}/{abi}")]
    public IActionResult GetApkByAbi([FromRoute] string versionCode, [FromRoute] string abi)
    {
        if (!int.TryParse(versionCode, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var parsed)
            || parsed <= 0)
        {
            return BadRequest(new { error = "INVALID_VERSION_CODE" });
        }

        var normalizedAbi = (abi ?? string.Empty).Trim().ToLowerInvariant();
        if (!AllowedAbis.Contains(normalizedAbi))
        {
            return BadRequest(new { error = "INVALID_ABI" });
        }

        var root = ResolveUpdatesDirectory();
        if (root is null)
            return NotFound(new { error = "UPDATES_NOT_CONFIGURED" });

        var candidates = new List<string>
        {
            Path.GetFullPath(Path.Combine(root, $"gdot-chat-{parsed}-{normalizedAbi}.apk")),
            Path.GetFullPath(Path.Combine(root, $"{parsed}-{normalizedAbi}.apk")),
        };

        if (normalizedAbi == "universal")
        {
            candidates.Add(Path.GetFullPath(Path.Combine(root, $"gdot-chat-{parsed}.apk")));
            candidates.Add(Path.GetFullPath(Path.Combine(root, $"{parsed}.apk")));
        }

        string? apkPath = FindExistingInsideRoot(root, candidates);
        if (apkPath is null)
            return NotFound(new { error = "APK_NOT_FOUND" });

        var info = new FileInfo(apkPath);
        var etag = new EntityTagHeaderValue($"\"v{parsed}-{normalizedAbi}-{info.Length}-{info.LastWriteTimeUtc.Ticks}\"");
        return PhysicalFile(apkPath, ApkContentType, $"gdot-chat-{parsed}-{normalizedAbi}.apk", info.LastWriteTimeUtc, etag, enableRangeProcessing: true);
    }

    private string? ResolveUpdatesDirectory()
    {
        if (string.IsNullOrWhiteSpace(_options.Directory))
            return null;
        var full = Path.GetFullPath(_options.Directory);
        return Directory.Exists(full) ? full : null;
    }

    private static string? FindExistingInsideRoot(string root, IEnumerable<string> candidates)
    {
        foreach (var candidate in candidates)
        {
            if (IsInsideRoot(root, candidate) && System.IO.File.Exists(candidate))
                return candidate;
        }
        return null;
    }

    private static bool IsInsideRoot(string root, string candidate)
    {
        var normalizedRoot = root.EndsWith(Path.DirectorySeparatorChar)
            ? root
            : root + Path.DirectorySeparatorChar;
        return candidate.StartsWith(normalizedRoot, StringComparison.Ordinal);
    }
}
