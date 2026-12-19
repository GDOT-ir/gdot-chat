using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Middleware;

/// <summary>
/// SEC-05: adds standard security response headers to every response (including 4xx/5xx and
/// short-circuited responses such as 429), via <c>OnStarting</c>. Never overwrites a header that the
/// endpoint already set. The restrictive CSP is skipped for Swagger UI in Development only.
/// </summary>
public sealed class SecurityHeadersMiddleware
{
    private readonly RequestDelegate _next;
    private readonly SecurityHeadersOptions _options;
    private readonly IHostEnvironment _environment;

    public SecurityHeadersMiddleware(RequestDelegate next, IOptions<SecurityHeadersOptions> options, IHostEnvironment environment)
    {
        _next = next;
        _options = options.Value;
        _environment = environment;
    }

    public Task InvokeAsync(HttpContext context)
    {
        if (_options.Enabled)
            context.Response.OnStarting(static state => { var (self, ctx) = ((SecurityHeadersMiddleware, HttpContext))state; self.Apply(ctx); return Task.CompletedTask; }, (this, context));
        return _next(context);
    }

    private void Apply(HttpContext context)
    {
        var h = context.Response.Headers;
        Set(h, "X-Content-Type-Options", "nosniff");
        Set(h, "X-Frame-Options", "DENY");
        Set(h, "Referrer-Policy", _options.ReferrerPolicy);
        Set(h, "Permissions-Policy", _options.PermissionsPolicy);
        Set(h, "Cross-Origin-Resource-Policy", _options.CrossOriginResourcePolicy);
        var swaggerInDev = _environment.IsDevelopment()
            && context.Request.Path.StartsWithSegments("/swagger", StringComparison.OrdinalIgnoreCase);
        if (!swaggerInDev)
            Set(h, "Content-Security-Policy", _options.ContentSecurityPolicy);
    }

    private static void Set(IHeaderDictionary headers, string name, string? value)
    {
        if (string.IsNullOrWhiteSpace(value) || headers.ContainsKey(name)) return;
        headers[name] = value.Trim();
    }
}
