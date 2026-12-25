using System.Text.Json;

namespace GdotChat.Api.Middleware;

/// <summary>
/// Step 11 cutover: every API call (<c>/v1/*</c>) must carry <c>X-Gdot-Client: &lt;semver&gt;</c> at or above
/// <c>Client:MinVersion</c> (default 0.4.0; P2-07: never lower). Older apps — which predate the header — get 426 Upgrade Required
/// with <c>{ "error": "UPGRADE_REQUIRED", "minVersion": "…" }</c> so they can show an update screen.
/// P2-15: SignalR hubs (<c>/hubs/*</c>, incl. negotiate and WebSocket upgrades) are gated too; the version comes
/// from the header or the <c>client_version</c> query parameter.
/// Round 5: <c>/v1/updates/*</c> and <c>/v1/server/info</c> are exempted so outdated clients can still
/// inspect server metadata and download signed APK updates directly from the server.
/// </summary>
public sealed class ClientVersionGateMiddleware
{
    public const string HeaderName = "X-Gdot-Client";
    public const string DefaultMinVersion = "0.4.0";

    /// <summary>
    /// P2-15: query parameter fallback for SignalR hub requests (<c>/hubs/*</c>). WebSocket handshakes from
    /// browsers / React Native cannot attach custom headers, so the client also sends <c>?client_version=</c>.
    /// </summary>
    public const string QueryParamName = "client_version";

    private readonly RequestDelegate _next;
    private readonly Version _min;
    private readonly string _minText;

    public ClientVersionGateMiddleware(RequestDelegate next, IConfiguration config)
    {
        _next = next;
        (_min, _minText) = ResolveMinVersion(config);
    }

    /// <summary>Longest X-Gdot-Client value recorded as a device's app version.</summary>
    public const int MaxRecordedVersionLength = 32;

    /// <summary>
    /// P2-07: <c>Client:MinVersion</c> (default <see cref="DefaultMinVersion"/>). Throws at startup when it is
    /// not a version or is below <see cref="DefaultMinVersion"/>: older apps predate the v4 protocol and USK
    /// rotation (gdot.own.usk_update.v1), so an operator can never re-admit them by mistake.
    /// </summary>
    public static (Version Min, string Text) ResolveMinVersion(IConfiguration config)
    {
        var text = config["Client:MinVersion"] is { Length: > 0 } v ? v.Trim() : DefaultMinVersion;
        var min = TryParse(text)
            ?? throw new InvalidOperationException($"Client:MinVersion '{text}' is not a version (expected MAJOR.MINOR.PATCH).");
        var floor = TryParse(DefaultMinVersion)!;
        if (min < floor)
            throw new InvalidOperationException(
                $"Client:MinVersion '{text}' is below the protocol floor {DefaultMinVersion}; older apps cannot rotate the USK or speak Signal protocol v4.");
        return (min, text);
    }

    /// <summary>
    /// P2-07: the normalised app version ("0.4.0") a device reported in X-Gdot-Client, or null when the
    /// header is missing, oversized or not a version.
    /// </summary>
    public static string? RecordableVersion(string? header)
    {
        if (string.IsNullOrWhiteSpace(header) || header.Length > MaxRecordedVersionLength) return null;
        var v = TryParse(header);
        if (v is null || v.Major < 0 || v.Minor < 0) return null;
        var text = $"{v.Major}.{v.Minor}.{v.Build}";
        return text.Length <= MaxRecordedVersionLength ? text : null;
    }

    /// <summary>"0.2.0", "0.2.0-beta.1", "0.2.0+42" → 0.2.0. Null when it is not a version.</summary>
    public static Version? TryParse(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        var core = text.Trim().Split('-', '+')[0];
        if (!Version.TryParse(core, out var v)) return null;
        // Normalise "0.2" and "0.2.0" to the same comparable value.
        return new Version(v.Major, v.Minor, Math.Max(v.Build, 0));
    }

    public static bool IsExemptPath(PathString path) =>
        path.StartsWithSegments("/v1/updates", StringComparison.OrdinalIgnoreCase)
        || path.Equals("/v1/server/info", StringComparison.OrdinalIgnoreCase)
        || path.StartsWithSegments("/v1/s2s", StringComparison.OrdinalIgnoreCase)
        || path.Equals("/v1/federation/info", StringComparison.OrdinalIgnoreCase);

    /// <summary>True for <c>/v1/*</c> (minus exempt paths) and, since P2-15, every SignalR hub path <c>/hubs/*</c>.</summary>
    public static bool IsGatedPath(PathString path) =>
        (path.StartsWithSegments("/v1", StringComparison.OrdinalIgnoreCase) && !IsExemptPath(path))
        || IsHubPath(path);

    public static bool IsHubPath(PathString path) =>
        path.StartsWithSegments("/hubs", StringComparison.OrdinalIgnoreCase);

    /// <summary>The header value; on <c>/hubs/*</c> falls back to <c>?client_version=</c> when the header is absent.</summary>
    public static string? SentVersion(HttpRequest request)
    {
        var header = request.Headers[HeaderName].ToString();
        if (!string.IsNullOrWhiteSpace(header)) return header;
        if (IsHubPath(request.Path) && request.Query.TryGetValue(QueryParamName, out var q))
            return q.ToString();
        return null;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        // CORS preflights carry no custom headers; the real request that follows is gated.
        if (IsGatedPath(context.Request.Path) && !HttpMethods.IsOptions(context.Request.Method))
        {
            var sent = TryParse(SentVersion(context.Request));
            if (sent is null || sent < _min)
            {
                // SEC-39: defense-in-depth — never write 426 JSON after response has started.
                if (context.Response.HasStarted)
                {
                    context.Abort();
                    return;
                }
                context.Response.StatusCode = StatusCodes.Status426UpgradeRequired;
                context.Response.ContentType = "application/json";
                await context.Response.WriteAsync(
                    JsonSerializer.Serialize(new { error = "UPGRADE_REQUIRED", minVersion = _minText }),
                    context.RequestAborted);
                return;
            }
        }
        await _next(context);
    }
}
