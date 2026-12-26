using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;

namespace GdotChat.Api.Security;

/// <summary>
/// SEC-70: enforces the runtime chunk body-size bound BEFORE any database lookup or
/// token/body processing on [DisableRequestSizeLimit] chunk-upload endpoints.
/// Works identically on both Kestrel and TestServer, for both declared Content-Length
/// and streamed/chunked request bodies.
/// </summary>
public static class ChunkBodySizeGuard
{
    public const string ErrorCode = "CHUNK_TOO_LARGE";

    public static IActionResult? ApplyAndCheck(ControllerBase controller, long maxBytes)
    {
        var feature = controller.HttpContext.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (feature is { IsReadOnly: false })
            feature.MaxRequestBodySize = maxBytes;

        if (controller.Request.ContentLength is long cl && cl > maxBytes)
            return ChunkTooLargeResult(controller);

        controller.Request.Body = new EnforceBodySizeLimitAttribute.BoundedReadStream(
            controller.Request.Body,
            maxBytes);
        return null;
    }

    public static IActionResult ChunkTooLargeResult(ControllerBase controller) =>
        controller.StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = ErrorCode });
}
