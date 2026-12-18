namespace GdotChat.Application.Options;

/// <summary>
/// Round 5: self-hosted signed APK update distribution configuration.
/// When <see cref="Directory"/> is empty or does not exist, update endpoints return 404.
/// </summary>
public sealed class UpdatesOptions
{
    public const string SectionName = "Updates";

    /// <summary>
    /// Local filesystem directory containing signed manifest JSON files (e.g. manifest.json or
    /// manifest.stable.json) and release APKs (gdot-chat-{versionCode}.apk or {versionCode}.apk).
    /// </summary>
    public string? Directory { get; set; }

    /// <summary>Default update channel when the query parameter is omitted.</summary>
    public string DefaultChannel { get; set; } = "stable";
}
