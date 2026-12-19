using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.Extensions.Logging;

namespace GdotChat.Infrastructure.Push;

/// <summary>
/// FEAT-04: Apple Push Notification service (APNs) HTTP/2 provider dispatcher for iOS.
/// Uses ES256 (P-256 .p8 AuthKey) JWT provider authentication cached for 45 minutes
/// (Apple allows up to 60 minutes). Sends strictly content-free silent background wake-ups.
/// </summary>
public sealed class ApnsPushDispatcher : IPushDispatcher, IDisposable
{
    private const string ProductionEndpoint = "https://api.push.apple.com";
    private const string SandboxEndpoint = "https://api.sandbox.push.apple.com";
    private static readonly TimeSpan JwtRefreshInterval = TimeSpan.FromMinutes(45);

    private readonly ApnsPushOptions _options;
    private readonly ILogger<ApnsPushDispatcher> _logger;
    private readonly HttpClient _http;
    private readonly bool _ownsHttp;
    private readonly Func<DateTimeOffset> _utcNow;
    private readonly ECDsa? _signingKey;
    private readonly object _jwtLock = new();

    private string? _cachedJwt;
    private DateTimeOffset _cachedJwtIssuedAt = DateTimeOffset.MinValue;

    public bool IsConfigured => _signingKey is not null;

    public bool IsPlatformConfigured(string platform) =>
        string.Equals(platform, PushPlatforms.Apns, StringComparison.OrdinalIgnoreCase) && IsConfigured;

    public ApnsPushDispatcher(
        ApnsPushOptions options,
        ILogger<ApnsPushDispatcher> logger,
        HttpClient? httpClient = null,
        Func<DateTimeOffset>? utcNow = null)
    {
        _options = options;
        _logger = logger;
        _utcNow = utcNow ?? (() => DateTimeOffset.UtcNow);
        _ownsHttp = httpClient is null;
        _http = httpClient ?? new HttpClient(new SocketsHttpHandler
        {
            EnableMultipleHttp2Connections = true,
            PooledConnectionLifetime = TimeSpan.FromMinutes(10),
        })
        {
            Timeout = TimeSpan.FromSeconds(Math.Clamp(options.TimeoutSeconds, 1, 15)),
        };

        if (!options.Enabled
            || string.IsNullOrWhiteSpace(options.KeyId)
            || string.IsNullOrWhiteSpace(options.TeamId)
            || string.IsNullOrWhiteSpace(options.BundleId))
        {
            return;
        }

        try
        {
            var pem = !string.IsNullOrWhiteSpace(options.KeyPem)
                ? options.KeyPem
                : (!string.IsNullOrWhiteSpace(options.KeyPath) && File.Exists(options.KeyPath)
                    ? File.ReadAllText(options.KeyPath)
                    : null);

            if (string.IsNullOrWhiteSpace(pem))
                return;

            var ecdsa = ECDsa.Create();
            ecdsa.ImportFromPem(pem.AsSpan());
            _signingKey = ecdsa;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "APNs disabled: failed to load P-256 .p8 signing key.");
            _signingKey = null;
        }
    }

    public Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default) =>
        SendAsync(
            token,
            new Dictionary<string, object>
            {
                ["aps"] = new Dictionary<string, object> { ["content-available"] = 1 },
                ["type"] = "gdot_wake",
            },
            ct);

    public Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default) =>
        SendAsync(
            token,
            new Dictionary<string, object>
            {
                ["aps"] = new Dictionary<string, object> { ["content-available"] = 1 },
                ["type"] = "gdot_probe",
                ["probeId"] = probeId,
            },
            ct);

    private async Task<PushDispatchResult> SendAsync(
        string token,
        Dictionary<string, object> payload,
        CancellationToken ct)
    {
        if (!IsConfigured)
            return new PushDispatchResult(false, "apns_not_configured");

        var trimmedToken = token?.Trim();
        if (string.IsNullOrWhiteSpace(trimmedToken))
            return new PushDispatchResult(false, "apns_invalid_token");

        try
        {
            var jwt = GetOrRefreshProviderJwt();
            var baseUrl = _options.UseSandbox ? SandboxEndpoint : ProductionEndpoint;
            var url = $"{baseUrl}/3/device/{Uri.EscapeDataString(trimmedToken)}";

            using var req = new HttpRequestMessage(HttpMethod.Post, url)
            {
                Version = HttpVersion.Version20,
                VersionPolicy = HttpVersionPolicy.RequestVersionOrLower,
                Content = new StringContent(
                    JsonSerializer.Serialize(payload),
                    Encoding.UTF8,
                    "application/json"),
            };

            req.Headers.Authorization = new AuthenticationHeaderValue("bearer", jwt);
            req.Headers.TryAddWithoutValidation("apns-topic", _options.BundleId!);
            req.Headers.TryAddWithoutValidation("apns-push-type", "background");
            req.Headers.TryAddWithoutValidation("apns-priority", "5");

            using var resp = await _http.SendAsync(req, ct);
            if (resp.IsSuccessStatusCode)
                return new PushDispatchResult(true);

            var status = (int)resp.StatusCode;
            var apnsReason = await TryReadApnsReasonAsync(resp, ct);
            if (resp.StatusCode == HttpStatusCode.Gone
                || string.Equals(apnsReason, "Unregistered", StringComparison.OrdinalIgnoreCase))
            {
                return new PushDispatchResult(false, "apns_unregistered");
            }

            return new PushDispatchResult(
                false,
                !string.IsNullOrWhiteSpace(apnsReason) ? $"apns_{apnsReason}" : $"apns_http_{status}");
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return new PushDispatchResult(false, "apns_timeout");
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "APNs dispatch failed.");
            return new PushDispatchResult(false, "apns_unreachable");
        }
    }

    internal string GetOrRefreshProviderJwt()
    {
        var now = _utcNow();
        lock (_jwtLock)
        {
            if (_cachedJwt is not null && (now - _cachedJwtIssuedAt) < JwtRefreshInterval)
                return _cachedJwt;

            var headerJson = JsonSerializer.Serialize(new
            {
                alg = "ES256",
                kid = _options.KeyId!,
            });
            var payloadJson = JsonSerializer.Serialize(new
            {
                iss = _options.TeamId!,
                iat = now.ToUnixTimeSeconds(),
            });

            var signingInput = $"{Base64UrlEncode(Encoding.UTF8.GetBytes(headerJson))}.{Base64UrlEncode(Encoding.UTF8.GetBytes(payloadJson))}";
            var signature = _signingKey!.SignData(
                Encoding.ASCII.GetBytes(signingInput),
                HashAlgorithmName.SHA256,
                DSASignatureFormat.IeeeP1363FixedFieldConcatenation);

            _cachedJwt = $"{signingInput}.{Base64UrlEncode(signature)}";
            _cachedJwtIssuedAt = now;
            return _cachedJwt;
        }
    }

    private static async Task<string?> TryReadApnsReasonAsync(HttpResponseMessage resp, CancellationToken ct)
    {
        try
        {
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (string.IsNullOrWhiteSpace(body))
                return null;

            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("reason", out var reasonEl)
                && reasonEl.ValueKind == JsonValueKind.String)
            {
                return reasonEl.GetString();
            }
        }
        catch
        {
            // Non-JSON error body from proxy or APNs.
        }
        return null;
    }

    private static string Base64UrlEncode(byte[] bytes) =>
        Convert.ToBase64String(bytes)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');

    public void Dispose()
    {
        _signingKey?.Dispose();
        if (_ownsHttp)
            _http.Dispose();
    }
}
