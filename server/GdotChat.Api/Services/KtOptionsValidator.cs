using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Services;

/// <summary>
/// SEC-60: Validates configured KT witness pull URLs at startup / options load.
/// Production requires absolute https:// URIs with no userinfo. Non-production allows
/// http:// or https:// at configuration validation time so dev/test configs can be inspected,
/// while OutboundHttpClientExtensions still enforces HTTPS-only on actual outbound fetches.
/// </summary>
public sealed class KtOptionsValidator : IValidateOptions<KtOptions>
{
    private readonly IHostEnvironment _environment;

    public KtOptionsValidator(IHostEnvironment environment)
    {
        _environment = environment;
    }

    public ValidateOptionsResult Validate(string? name, KtOptions options)
    {
        if (options.Witnesses is null || options.Witnesses.Count == 0)
            return ValidateOptionsResult.Success;

        var errors = new List<string>();
        var isProduction = _environment.IsProduction();

        for (var i = 0; i < options.Witnesses.Count; i++)
        {
            var w = options.Witnesses[i];
            if (string.IsNullOrWhiteSpace(w.Url))
                continue;

            var label = string.IsNullOrWhiteSpace(w.Id) ? $"index {i}" : w.Id;
            if (!Uri.TryCreate(w.Url, UriKind.Absolute, out var uri))
            {
                errors.Add($"Kt:Witnesses:{i}:Url ({label}) must be a valid absolute URI.");
                continue;
            }

            if (string.IsNullOrWhiteSpace(uri.Host))
                errors.Add($"Kt:Witnesses:{i}:Url ({label}) must specify a non-empty host.");

            if (!string.IsNullOrEmpty(uri.UserInfo))
                errors.Add($"Kt:Witnesses:{i}:Url ({label}) must not contain userinfo credentials.");

            if (isProduction)
            {
                if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
                    errors.Add($"Kt:Witnesses:{i}:Url ({label}) must use https:// in Production (got '{uri.Scheme}').");
            }
            else if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)
                && !string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase))
            {
                errors.Add($"Kt:Witnesses:{i}:Url ({label}) must use https:// or http:// (got '{uri.Scheme}').");
            }
        }

        return errors.Count == 0
            ? ValidateOptionsResult.Success
            : ValidateOptionsResult.Fail(errors);
    }
}
