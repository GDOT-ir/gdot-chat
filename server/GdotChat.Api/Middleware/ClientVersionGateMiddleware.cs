using System.Text.Json;

namespace GdotChat.Api.Middleware;

/// <summary>
/// Step 11 cutover: every API call (<c>/v1/*</c>) must carry <c>X-Gdot-Client: &lt;semver&gt;</c> at or above
/// <c>Client:MinVersion</c> (default 0.3.0). Older apps — which predate the header — get 426 Upgrade Required
/// with <c>{ "error": "UPGRADE_REQUIRED", "minVersion": "…" }</c> so they can show an update screen.
/// Round 5: <c>/v1/updates/*</c> and <c>/v1/server/info</c> are exempted so outdated clients can still
/// inspect server metadata and download signed APK updates directly from the server.
/// </summary>
public sealed class ClientVersionGateMiddleware
{
    public const string HeaderName = "X-Gdot-Client";
    public const string DefaultMinVersion = "0.4.0";

    private readonly RequestDelegate _next;
    private readonly Version _min;
    private readonly string _minText;

    public ClientVersionGateMiddleware(RequestDelegate next, IConfiguration config)
    {
        _next = next;
        _minText = config["Client:MinVersion"] is { Length: > 0 } v ? v : DefaultMinVersion;
        _min = TryParse(_minText) ?? throw new InvalidOperationException($"Client:MinVersion '{_minText}' is not a version.");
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

    public async Task InvokeAsync(HttpContext context)
    {
        // CORS preflights carry no custom headers; the real request that follows is gated.
        if (context.Request.Path.StartsWithSegments("/v1")
            && !IsExemptPath(context.Request.Path)
            && !HttpMethods.IsOptions(context.Request.Method))
        {
            var sent = TryParse(context.Request.Headers[HeaderName].ToString());
            if (sent is null || sent < _min)
            {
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
