using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Push;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace GdotChat.Tests.Push;

/// <summary>
/// FEAT-43 Option A: FcmPushDispatcher distinguishes HTTP timeout (transient failure) from caller
/// cancellation (rethrows OperationCanceledException) and enforces exact token_uri at load time.
/// Uses an ephemeral synthetic RSA key written to a temp file (no real credentials).
/// </summary>
public sealed class FcmPushDispatcherFeat43Tests : IDisposable
{
    private readonly List<string> _tempFiles = [];

    private string WriteSyntheticServiceAccount(string? tokenUri = null, bool omitTokenUri = false)
    {
        using var rsa = RSA.Create(2048);
        var pem = rsa.ExportPkcs8PrivateKeyPem();
        var dict = new Dictionary<string, string>
        {
            ["project_id"] = "synthetic-project",
            ["client_email"] = "fcm-test@synthetic-project.iam.gserviceaccount.com",
            ["private_key"] = pem,
        };
        if (!omitTokenUri)
            dict["token_uri"] = tokenUri ?? FcmPushDispatcher.ExpectedTokenUri;
        var path = Path.Combine(Path.GetTempPath(), $"gdot-fcm-test-{Guid.NewGuid():N}.json");
        File.WriteAllText(path, JsonSerializer.Serialize(dict), Encoding.UTF8);
        _tempFiles.Add(path);
        return path;
    }

    public void Dispose()
    {
        foreach (var f in _tempFiles)
        {
            try { if (File.Exists(f)) File.Delete(f); } catch { }
        }
    }

    [Fact]
    public void LoadServiceAccount_AcceptsExactDefaultOrOmittedTokenUri()
    {
        using var d1 = new FcmPushDispatcher(
            new PushOptions { FcmEnabled = true, FcmServiceAccountPath = WriteSyntheticServiceAccount(omitTokenUri: true) },
            NullLogger<FcmPushDispatcher>.Instance);
        using var d2 = new FcmPushDispatcher(
            new PushOptions { FcmEnabled = true, FcmServiceAccountPath = WriteSyntheticServiceAccount(FcmPushDispatcher.ExpectedTokenUri) },
            NullLogger<FcmPushDispatcher>.Instance);
        Assert.True(d1.IsConfigured);
        Assert.True(d2.IsConfigured);
    }

    [Theory]
    [InlineData("http://oauth2.googleapis.com/token")]
    [InlineData("https://oauth2.googleapis.com/token/")]
    [InlineData("https://oauth2.googleapis.com/token?x=1")]
    [InlineData("https://evil.example/token")]
    [InlineData("https://OAUTH2.GOOGLEAPIS.COM/token")]
    [InlineData(" https://oauth2.googleapis.com/token ")]
    public void LoadServiceAccount_RejectsNonExactTokenUri(string badUri)
    {
        var path = WriteSyntheticServiceAccount(badUri);
        var ex = Assert.Throws<InvalidOperationException>(() =>
            new FcmPushDispatcher(
                new PushOptions { FcmEnabled = true, FcmServiceAccountPath = path },
                NullLogger<FcmPushDispatcher>.Instance));
        Assert.Contains("token_uri", ex.Message);
    }

    [Fact]
    public async Task SendWakeAsync_HttpTimeout_ReturnsTransientFailure()
    {
        var path = WriteSyntheticServiceAccount();
        var handler = new StubHandler(req =>
        {
            if (req.RequestUri!.Host == "oauth2.googleapis.com")
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"access_token":"tok","expires_in":3600}""", Encoding.UTF8, "application/json"),
                });
            throw new TaskCanceledException("Simulated HTTP timeout");
        });
        using var http = new HttpClient(handler);
        using var dispatcher = new FcmPushDispatcher(
            new PushOptions { FcmEnabled = true, FcmServiceAccountPath = path },
            NullLogger<FcmPushDispatcher>.Instance,
            http);
        var res = await dispatcher.SendWakeAsync("device-token", CancellationToken.None);
        Assert.False(res.Delivered);
        Assert.Equal("server_fcm_unreachable", res.Reason);
    }

    [Fact]
    public async Task SendWakeAsync_CallerCancellation_RethrowsOperationCanceledException()
    {
        var path = WriteSyntheticServiceAccount();
        using var cts = new CancellationTokenSource();
        var handler = new StubHandler(_ =>
        {
            cts.Cancel();
            throw new OperationCanceledException(cts.Token);
        });
        using var http = new HttpClient(handler);
        using var dispatcher = new FcmPushDispatcher(
            new PushOptions { FcmEnabled = true, FcmServiceAccountPath = path },
            NullLogger<FcmPushDispatcher>.Instance,
            http);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => dispatcher.SendWakeAsync("device-token", cts.Token));
    }

    private sealed class StubHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> fn) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => fn(request);
    }
}
