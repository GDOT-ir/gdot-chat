using System.Diagnostics;

namespace GdotChat.Api.Observability;

public sealed class HttpMetricsMiddleware
{
    private readonly RequestDelegate _next;
    private readonly GdotMetricsCollector _metrics;

    public HttpMetricsMiddleware(RequestDelegate next, GdotMetricsCollector metrics)
    {
        _next = next;
        _metrics = metrics;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        if (context.Request.Path.Equals("/metrics", StringComparison.OrdinalIgnoreCase))
        {
            await _next(context);
            return;
        }

        var start = Stopwatch.GetTimestamp();
        try
        {
            await _next(context);
        }
        finally
        {
            var elapsedMs = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
            _metrics.RecordHttpRequest(context.Request.Method, context.Response.StatusCode, elapsedMs);
        }
    }
}
