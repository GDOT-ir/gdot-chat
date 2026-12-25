using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Metadata;
using Microsoft.AspNetCore.Mvc;

namespace GdotChat.Api.Security;

/// <summary>
/// SEC-43 Option 3: Global 2 MiB request-body cap shared by Kestrel (<c>MaxRequestBodySize</c>)
/// and hosts without Kestrel's body-size enforcement (such as <c>TestServer</c> / reverse proxies).
///
/// Endpoints decorated with <see cref="DisableRequestSizeLimitAttribute"/> (the SEC-47 chunk
/// upload endpoints, which enforce their own runtime <c>IHttpMaxRequestBodySizeFeature</c> limit)
/// are skipped so large attachment and history-blob chunk uploads keep working.
/// Tighter per-endpoint limits (e.g., 1 MiB on relay and pre-key uploads) remain enforced by
/// their own <see cref="RequestSizeLimitAttribute"/> / <see cref="EnforceBodySizeLimitAttribute"/>
/// after endpoint auth filters run.
/// </summary>
public sealed class GlobalRequestBodySizeMiddleware
{
    public const long GlobalMaxRequestBodyBytes = 2L * 1024L * 1024L; // 2 MiB

    private readonly RequestDelegate _next;

    public GlobalRequestBodySizeMiddleware(RequestDelegate next) => _next = next;

    public async Task InvokeAsync(HttpContext context)
    {
        var endpoint = context.GetEndpoint();
        if (endpoint is not null)
        {
            var disableMeta = endpoint.Metadata.GetMetadata<DisableRequestSizeLimitAttribute>();
            var sizeMeta = endpoint.Metadata.GetMetadata<IRequestSizeLimitMetadata>();
            if (disableMeta is not null || (sizeMeta is not null && sizeMeta.MaxRequestBodySize is null))
            {
                await _next(context);
                return;
            }
        }

        if (context.Request.ContentLength is long cl && cl > GlobalMaxRequestBodyBytes)
        {
            await WriteTooLargeAsync(context);
            return;
        }

        var original = context.Request.Body;
        context.Request.Body = new EnforceBodySizeLimitAttribute.BoundedReadStream(original, GlobalMaxRequestBodyBytes);
        try
        {
            await _next(context);
        }
        catch (BadHttpRequestException ex)
            when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge && !context.Response.HasStarted)
        {
            await WriteTooLargeAsync(context);
        }
        finally
        {
            context.Request.Body = original;
        }
    }

    private static Task WriteTooLargeAsync(HttpContext context)
    {
        // SEC-39: defense-in-depth — never write 413 JSON after response headers/bytes started.
        if (context.Response.HasStarted)
        {
            context.Abort();
            return Task.CompletedTask;
        }
        context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
        return context.Response.WriteAsJsonAsync(new
        {
            error = "Request body exceeds the maximum allowed size",
            maxBytes = GlobalMaxRequestBodyBytes,
        });
    }
}
