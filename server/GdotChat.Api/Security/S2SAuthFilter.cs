using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Security;

/// <summary>
/// Resource filter gating all <c>/v1/s2s/*</c> endpoints BEFORE model binding reads the request body.
/// Verifies <c>gdot/s2s-req/v1</c> Ed25519 signature over the exact raw body bytes, allow-list
/// membership, clock skew, nonce replay protection, and per-peer rate limit.
/// </summary>
public sealed class S2SAuthFilter : IAsyncResourceFilter
{
    public const string OriginDomainItemKey = "Gdot.S2S.OriginDomain";

    private readonly S2SRequestVerifier _verifier;
    private readonly IOptionsMonitor<FederationOptions> _options;

    public S2SAuthFilter(S2SRequestVerifier verifier, IOptionsMonitor<FederationOptions> options)
    {
        _verifier = verifier;
        _options = options;
    }

    public async Task OnResourceExecutionAsync(ResourceExecutingContext context, ResourceExecutionDelegate next)
    {
        var req = context.HttpContext.Request;
        req.EnableBuffering();

        byte[] bodyBytes;
        using (var ms = new MemoryStream())
        {
            req.Body.Position = 0;
            await req.Body.CopyToAsync(ms, context.HttpContext.RequestAborted);
            bodyBytes = ms.ToArray();
            req.Body.Position = 0;
        }

        var pathAndQuery = (req.Path.Value ?? "/") + req.QueryString.Value;
        var result = _verifier.Verify(
            _options.CurrentValue,
            req.Method,
            pathAndQuery,
            bodyBytes,
            req.Headers[S2SHeaders.Origin].FirstOrDefault(),
            req.Headers[S2SHeaders.Destination].FirstOrDefault(),
            req.Headers[S2SHeaders.Timestamp].FirstOrDefault(),
            req.Headers[S2SHeaders.Nonce].FirstOrDefault(),
            req.Headers[S2SHeaders.Signature].FirstOrDefault());

        if (!result.IsValid)
        {
            context.Result = new ObjectResult(new
            {
                error = result.ErrorCode,
                message = result.ErrorMessage,
            })
            {
                StatusCode = result.HttpStatusCode,
            };
            return;
        }

        context.HttpContext.Items[OriginDomainItemKey] = result.AuthenticatedOriginDomain!;
        await next();
    }
}
