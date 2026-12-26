using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.Extensions.Logging;

namespace GdotChat.Infrastructure.Push;

/// <summary>
/// Optional Round 5 FCM HTTP v1 dispatcher. Only registered when <c>Push:FcmEnabled=true</c>
/// and a valid service-account JSON file exists on disk outside the repository.
/// Sends strictly content-free data-only wake-up ticks ({ type: "wake" } or { type: "probe", probeId }).
/// </summary>
public sealed class FcmPushDispatcher : IPushDispatcher, IDisposable
{
    public const string ExpectedTokenUri = "https://oauth2.googleapis.com/token";

    private sealed record ServiceAccount(
        string ProjectId,
        string ClientEmail,
        string PrivateKeyPem,
        string TokenUri);

    private readonly ServiceAccount _sa;
    private readonly HttpClient _http;
    private readonly ILogger<FcmPushDispatcher> _logger;
    private readonly SemaphoreSlim _tokenLock = new(1, 1);
    private string? _cachedAccessToken;
    private DateTimeOffset _tokenExpiresAt = DateTimeOffset.MinValue;

    public bool IsConfigured => true;

    public FcmPushDispatcher(PushOptions options, ILogger<FcmPushDispatcher> logger, HttpClient? httpClient = null)
    {
        _logger = logger;
        _sa = LoadServiceAccount(options);
        var timeoutSeconds = Math.Clamp(options.TimeoutSeconds, 1, 15);
        _http = httpClient ?? new HttpClient { Timeout = TimeSpan.FromSeconds(timeoutSeconds) };
    }

    public Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default) =>
        SendDataTickAsync(token, new Dictionary<string, string> { ["type"] = "wake" }, ct);

    public Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default) =>
        SendDataTickAsync(token, new Dictionary<string, string>
        {
            ["type"] = "probe",
            ["probeId"] = probeId,
        }, ct);

    private async Task<PushDispatchResult> SendDataTickAsync(
        string deviceToken,
        Dictionary<string, string> data,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(deviceToken))
            return new PushDispatchResult(false, "no_push_token");

        try
        {
            var accessToken = await GetAccessTokenAsync(ct);
            if (string.IsNullOrEmpty(accessToken))
                return new PushDispatchResult(false, "server_fcm_unreachable");

            var endpoint = $"https://fcm.googleapis.com/v1/projects/{_sa.ProjectId}/messages:send";
            var payload = new
            {
                message = new
                {
                    token = deviceToken,
                    data,
                    android = new { priority = "HIGH" },
                },
            };

            using var req = new HttpRequestMessage(HttpMethod.Post, endpoint)
            {
                Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
            };
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);

            using var res = await _http.SendAsync(req, ct);
            if (res.IsSuccessStatusCode)
                return new PushDispatchResult(true);

            _logger.LogWarning("FCM dispatch failed with HTTP {Status}", (int)res.StatusCode);
            return new PushDispatchResult(false, "server_fcm_unreachable");
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            // HTTP client timeout (caller token is still active): treat as transient delivery failure.
            // Caller/host shutdown cancellation (ct.IsCancellationRequested) propagates untouched.
            return new PushDispatchResult(false, "server_fcm_unreachable");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "FCM dispatch threw an exception");
            return new PushDispatchResult(false, "server_fcm_unreachable");
        }
    }

    private async Task<string?> GetAccessTokenAsync(CancellationToken ct)
    {
        if (_cachedAccessToken is not null && DateTimeOffset.UtcNow < _tokenExpiresAt.AddMinutes(-2))
            return _cachedAccessToken;

        await _tokenLock.WaitAsync(ct);
        try
        {
            if (_cachedAccessToken is not null && DateTimeOffset.UtcNow < _tokenExpiresAt.AddMinutes(-2))
                return _cachedAccessToken;

            var now = DateTimeOffset.UtcNow;
            var header = Base64Url(Encoding.UTF8.GetBytes("{\"alg\":\"RS256\",\"typ\":\"JWT\"}"));
            var claimObj = new
            {
                iss = _sa.ClientEmail,
                scope = "https://www.googleapis.com/auth/firebase.messaging",
                aud = _sa.TokenUri,
                iat = now.ToUnixTimeSeconds(),
                exp = now.AddMinutes(55).ToUnixTimeSeconds(),
            };
            var claims = Base64Url(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(claimObj)));
            var signingInput = $"{header}.{claims}";

            using var rsa = RSA.Create();
            rsa.ImportFromPem(_sa.PrivateKeyPem);
            var sig = rsa.SignData(Encoding.UTF8.GetBytes(signingInput), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            var jwt = $"{signingInput}.{Base64Url(sig)}";

            using var form = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["grant_type"] = "urn:ietf:params:oauth:grant-type:jwt-bearer",
                ["assertion"] = jwt,
            });
            using var res = await _http.PostAsync(_sa.TokenUri, form, ct);
            if (!res.IsSuccessStatusCode)
                return null;

            using var doc = await JsonDocument.ParseAsync(await res.Content.ReadAsStreamAsync(ct), cancellationToken: ct);
            if (!doc.RootElement.TryGetProperty("access_token", out var tokenProp))
                return null;

            var expiresIn = doc.RootElement.TryGetProperty("expires_in", out var expProp) && expProp.TryGetInt32(out var secs)
                ? secs
                : 3000;
            _cachedAccessToken = tokenProp.GetString();
            _tokenExpiresAt = DateTimeOffset.UtcNow.AddSeconds(expiresIn);
            return _cachedAccessToken;
        }
        finally
        {
            _tokenLock.Release();
        }
    }

    private static ServiceAccount LoadServiceAccount(PushOptions options)
    {
        if (string.IsNullOrWhiteSpace(options.FcmServiceAccountPath) || !File.Exists(options.FcmServiceAccountPath))
            throw new InvalidOperationException("Push:FcmServiceAccountPath must point to an existing service account JSON file.");

        using var doc = JsonDocument.Parse(File.ReadAllText(options.FcmServiceAccountPath));
        var root = doc.RootElement;
        var projectId = !string.IsNullOrWhiteSpace(options.FcmProjectId)
            ? options.FcmProjectId.Trim()
            : root.GetProperty("project_id").GetString() ?? throw new InvalidOperationException("Missing project_id in FCM service account JSON.");
        var clientEmail = root.GetProperty("client_email").GetString()
            ?? throw new InvalidOperationException("Missing client_email in FCM service account JSON.");
        var privateKey = root.GetProperty("private_key").GetString()
            ?? throw new InvalidOperationException("Missing private_key in FCM service account JSON.");
        var tokenUri = root.TryGetProperty("token_uri", out var uriProp) && !string.IsNullOrWhiteSpace(uriProp.GetString())
            ? uriProp.GetString()!
            : ExpectedTokenUri;

        if (!string.Equals(tokenUri, ExpectedTokenUri, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"Unsupported FCM service account token_uri; expected '{ExpectedTokenUri}'.");
        }

        return new ServiceAccount(projectId, clientEmail, privateKey, tokenUri);
    }

    private static string Base64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public void Dispose()
    {
        _tokenLock.Dispose();
        _http.Dispose();
    }
}
