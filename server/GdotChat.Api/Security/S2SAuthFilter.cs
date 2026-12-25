using System.Buffers;
using System.Security.Cryptography;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Security;

/// <summary>
/// Resource filter gating all <c>/v1/s2s/*</c> endpoints BEFORE model binding reads the request body.
/// Two-phase verification (SEC-03):
/// <list type="number">
/// <item>Header pre-validation (federation enabled, origin/destination, allow-list, timestamp skew, nonce
/// format, signature encoding) runs before a single body byte is read.</item>
/// <item>Only then is the body streamed in 16 KB chunks into an incremental SHA-256 under a strict
/// <see cref="FederationOptions.MaxS2SRequestBodyBytes"/> cap (413 on overflow, even for chunked uploads),
/// the Ed25519 signature is verified over the hash, and the nonce/rate limit are committed.</item>
/// </list>
/// </summary>
public sealed class S2SAuthFilter : IAsyncResourceFilter
{
    public const string OriginDomainItemKey = "Gdot.S2S.OriginDomain";
    public const string BodyTooLargeErrorCode = "S2S_BODY_TOO_LARGE";
    public const int ReadChunkBytes = 16 * 1024;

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
        var opts = _options.CurrentValue;

        // Phase 1: headers only — zero body bytes read for unauthenticated / disallowed traffic.
        var headers = _verifier.ValidateHeaders(
            opts,
            req.Headers[S2SHeaders.Origin].FirstOrDefault(),
            req.Headers[S2SHeaders.Destination].FirstOrDefault(),
            req.Headers[S2SHeaders.Timestamp].FirstOrDefault(),
            req.Headers[S2SHeaders.Nonce].FirstOrDefault(),
            req.Headers[S2SHeaders.Signature].FirstOrDefault());
        if (!headers.IsValid)
        {
            context.Result = Error(headers.Failure!);
            return;
        }

        var maxBodyBytes = opts.EffectiveMaxS2SRequestBodyBytes;
        // SEC-35: honor tighter per-endpoint declarative limits and the configured relay cap
        // BEFORE buffering/streaming the body and before [FromBody] deserialization.
        foreach (var metadata in context.ActionDescriptor.EndpointMetadata)
        {
            if (metadata is EnforceBodySizeLimitAttribute enforce && enforce.MaxBytes < maxBodyBytes)
                maxBodyBytes = (int)Math.Max(1, enforce.MaxBytes);
        }
        if (req.Path.Equals("/v1/s2s/relay", StringComparison.OrdinalIgnoreCase))
            maxBodyBytes = Math.Min(maxBodyBytes, opts.Relay.EffectiveMaxRelayBodyBytes);

        if (req.ContentLength is long cl && cl > maxBodyBytes)
        {
            context.Result = TooLarge(maxBodyBytes);
            return;
        }

        req.EnableBuffering(bufferThreshold: Math.Min(64 * 1024, maxBodyBytes), bufferLimit: maxBodyBytes);

        string bodySha256Hex;
        var buffer = ArrayPool<byte>.Shared.Rent(ReadChunkBytes);
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long totalBytes = 0;
            req.Body.Position = 0;
            while (true)
            {
                int read;
                try
                {
                    read = await req.Body.ReadAsync(buffer.AsMemory(0, ReadChunkBytes), context.HttpContext.RequestAborted);
                }
                catch (IOException) when (!context.HttpContext.RequestAborted.IsCancellationRequested)
                {
                    // FileBufferingReadStream throws IOException once bufferLimit is exceeded.
                    context.Result = TooLarge(maxBodyBytes);
                    return;
                }
                catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
                {
                    context.Result = TooLarge(maxBodyBytes);
                    return;
                }

                if (read == 0)
                    break;

                totalBytes += read;
                if (totalBytes > maxBodyBytes)
                {
                    context.Result = TooLarge(maxBodyBytes);
                    return;
                }

                hash.AppendData(buffer, 0, read);
            }

            bodySha256Hex = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
            req.Body.Position = 0;
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }

        // Phase 2: signature over streamed hash, then nonce + per-peer rate limit.
        var pathAndQuery = (req.Path.Value ?? "/") + req.QueryString.Value;
        var result = _verifier.VerifyBodyHashAndCommit(opts, headers.Validated!, req.Method, pathAndQuery, bodySha256Hex);
        if (!result.IsValid)
        {
            context.Result = Error(result);
            return;
        }

        context.HttpContext.Items[OriginDomainItemKey] = result.AuthenticatedOriginDomain!;
        await next();
    }

    private static ObjectResult Error(S2SVerificationResult result) =>
        new(new { error = result.ErrorCode, message = result.ErrorMessage }) { StatusCode = result.HttpStatusCode };

    private static ObjectResult TooLarge(int maxBodyBytes) =>
        new(new
        {
            error = BodyTooLargeErrorCode,
            message = $"S2S request body exceeds the {maxBodyBytes}-byte limit.",
            maxBytes = maxBodyBytes,
        })
        { StatusCode = StatusCodes.Status413PayloadTooLarge };
}
