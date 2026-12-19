using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using GdotChat.Api.Middleware;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class UpdatesAndPushTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public UpdatesAndPushTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    private sealed class FakeReachablePushDispatcher : IPushDispatcher
    {
        public bool IsConfigured => true;
        public List<(string Token, string ProbeId)> Probes { get; } = [];
        public bool Succeed { get; set; } = true;

        public Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default) =>
            Task.FromResult(Succeed ? new PushDispatchResult(true) : new PushDispatchResult(false, "server_fcm_unreachable"));

        public Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default)
        {
            Probes.Add((token, probeId));
            return Task.FromResult(Succeed
                ? new PushDispatchResult(true)
                : new PushDispatchResult(false, "server_fcm_unreachable"));
        }
    }

    private sealed record PushProbeDto(bool FcmConfigured, bool FcmReachable, string? Reason, string? ProbeId);

    [Fact]
    public async Task UpdatesEndpoints_Return404WhenUnconfigured_AndExemptFrom426()
    {
        using var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Remove(ClientVersionGateMiddleware.HeaderName);
        client.DefaultRequestHeaders.Add(ClientVersionGateMiddleware.HeaderName, "0.1.0");

        var manifestRes = await client.GetAsync("/v1/updates/manifest");
        Assert.Equal(HttpStatusCode.NotFound, manifestRes.StatusCode);

        var apkRes = await client.GetAsync("/v1/updates/apk/42");
        Assert.Equal(HttpStatusCode.NotFound, apkRes.StatusCode);

        var serverInfoRes = await client.GetAsync("/v1/server/info");
        Assert.Equal(HttpStatusCode.OK, serverInfoRes.StatusCode);
    }

    [Fact]
    public async Task UpdatesEndpoints_ServeManifestAndApk_WithRangeAndPathValidation()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"gdot-updates-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        try
        {
            var manifestJson = JsonSerializer.Serialize(new
            {
                statement = "{\"type\":\"gdot/apk-update/v1\",\"channel\":\"stable\",\"versionName\":\"0.4.0\",\"versionCode\":4}",
                signature = "dGVzdC1zaWc=",
            });
            await File.WriteAllTextAsync(Path.Combine(dir, "manifest.json"), manifestJson);

            var apkBytes = new byte[4096];
            Random.Shared.NextBytes(apkBytes);
            await File.WriteAllBytesAsync(Path.Combine(dir, "gdot-chat-4.apk"), apkBytes);

            await using var custom = _factory.WithWebHostBuilder(b =>
            {
                b.UseSetting("Updates:Directory", dir);
            });
            using var client = custom.CreateClient();
            // Simulate an outdated client blocked by 426 on normal routes.
            client.DefaultRequestHeaders.Remove(ClientVersionGateMiddleware.HeaderName);
            client.DefaultRequestHeaders.Add(ClientVersionGateMiddleware.HeaderName, "0.1.0");

            // Manifest served with Cache-Control: no-store even for old client.
            var manifestRes = await client.GetAsync("/v1/updates/manifest?channel=stable");
            Assert.Equal(HttpStatusCode.OK, manifestRes.StatusCode);
            Assert.Contains("no-store", manifestRes.Headers.CacheControl?.ToString() ?? string.Empty);
            var body = await manifestRes.Content.ReadAsStringAsync();
            Assert.Contains("gdot/apk-update/v1", body);

            // Invalid channel (path traversal) rejected with 400.
            var badChan = await client.GetAsync("/v1/updates/manifest?channel=../etc");
            Assert.Equal(HttpStatusCode.BadRequest, badChan.StatusCode);

            // Invalid versionCode rejected with 400.
            var badVer = await client.GetAsync("/v1/updates/apk/0");
            Assert.Equal(HttpStatusCode.BadRequest, badVer.StatusCode);
            var badVer2 = await client.GetAsync("/v1/updates/apk/notanint");
            Assert.Equal(HttpStatusCode.BadRequest, badVer2.StatusCode);

            // Valid APK streams with right content-type and byte-for-byte match.
            var apkRes = await client.GetAsync("/v1/updates/apk/4");
            Assert.Equal(HttpStatusCode.OK, apkRes.StatusCode);
            Assert.Equal("application/vnd.android.package-archive", apkRes.Content.Headers.ContentType?.MediaType);
            var downloaded = await apkRes.Content.ReadAsByteArrayAsync();
            Assert.Equal(apkBytes, downloaded);

            // Range request works.
            using var rangeReq = new HttpRequestMessage(HttpMethod.Get, "/v1/updates/apk/4");
            rangeReq.Headers.Range = new RangeHeaderValue(0, 127);
            var rangeRes = await client.SendAsync(rangeReq);
            Assert.Equal(HttpStatusCode.PartialContent, rangeRes.StatusCode);
            var slice = await rangeRes.Content.ReadAsByteArrayAsync();
            Assert.Equal(128, slice.Length);
            Assert.Equal(apkBytes[..128], slice);

            // /v1/server/info reports UpdatesAvailable=true.
            var infoJson = await client.GetStringAsync("/v1/server/info");
            using var doc = JsonDocument.Parse(infoJson);
            Assert.True(doc.RootElement.GetProperty("updatesAvailable").GetBoolean());
            Assert.False(doc.RootElement.GetProperty("pushFcmConfigured").GetBoolean());
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task UpdatesEndpoints_ServePerAbiApks_WithValidationAndUniversalFallback()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"gdot-updates-abi-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        try
        {
            var arm64Bytes = new byte[2048];
            var x86Bytes = new byte[1536];
            var universalBytes = new byte[4096];
            Random.Shared.NextBytes(arm64Bytes);
            Random.Shared.NextBytes(x86Bytes);
            Random.Shared.NextBytes(universalBytes);

            await File.WriteAllBytesAsync(Path.Combine(dir, "gdot-chat-7-arm64-v8a.apk"), arm64Bytes);
            await File.WriteAllBytesAsync(Path.Combine(dir, "7-x86.apk"), x86Bytes);
            await File.WriteAllBytesAsync(Path.Combine(dir, "gdot-chat-7.apk"), universalBytes);

            await using var custom = _factory.WithWebHostBuilder(b =>
            {
                b.UseSetting("Updates:Directory", dir);
            });
            using var client = custom.CreateClient();
            client.DefaultRequestHeaders.Remove(ClientVersionGateMiddleware.HeaderName);
            client.DefaultRequestHeaders.Add(ClientVersionGateMiddleware.HeaderName, "0.1.0");

            // Valid ABI split APK (gdot-chat-{v}-{abi}.apk)
            var arm64Res = await client.GetAsync("/v1/updates/apk/7/arm64-v8a");
            Assert.Equal(HttpStatusCode.OK, arm64Res.StatusCode);
            Assert.Equal("application/vnd.android.package-archive", arm64Res.Content.Headers.ContentType?.MediaType);
            Assert.NotNull(arm64Res.Headers.ETag);
            Assert.Equal(arm64Bytes, await arm64Res.Content.ReadAsByteArrayAsync());

            // Valid ABI split APK ({v}-{abi}.apk naming)
            var x86Res = await client.GetAsync("/v1/updates/apk/7/x86");
            Assert.Equal(HttpStatusCode.OK, x86Res.StatusCode);
            Assert.Equal(x86Bytes, await x86Res.Content.ReadAsByteArrayAsync());

            // Missing ABI split returns 404 APK_NOT_FOUND
            var missingRes = await client.GetAsync("/v1/updates/apk/7/x86_64");
            Assert.Equal(HttpStatusCode.NotFound, missingRes.StatusCode);

            // Universal ABI falls back to gdot-chat-{v}.apk when gdot-chat-{v}-universal.apk is absent
            var universalRes = await client.GetAsync("/v1/updates/apk/7/universal");
            Assert.Equal(HttpStatusCode.OK, universalRes.StatusCode);
            Assert.Equal(universalBytes, await universalRes.Content.ReadAsByteArrayAsync());

            // Legacy route continues to serve universal APK
            var legacyRes = await client.GetAsync("/v1/updates/apk/7");
            Assert.Equal(HttpStatusCode.OK, legacyRes.StatusCode);
            Assert.Equal(universalBytes, await legacyRes.Content.ReadAsByteArrayAsync());

            // Invalid ABI rejected with 400 INVALID_ABI
            var badAbiRes = await client.GetAsync("/v1/updates/apk/7/mips64");
            Assert.Equal(HttpStatusCode.BadRequest, badAbiRes.StatusCode);
            var badAbiBody = await badAbiRes.Content.ReadAsStringAsync();
            Assert.Contains("INVALID_ABI", badAbiBody);
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task PushProbe_DefaultsToNoOp_AndSupportsConfiguredDispatcherWithTokenLifecycle()
    {
        // 1. Default server: NoOpPushDispatcher -> fcmConfigured=false, fcmReachable=false.
        using var anon = _factory.CreateClient();
        var auth = await anon.RegisterAsync();

        using var authed = TestFlows.ClientFor(_factory, auth);
        var defaultProbe = await authed.PostAsync("/v1/push/probe", null);
        Assert.Equal(HttpStatusCode.OK, defaultProbe.StatusCode);
        var defaultDto = await defaultProbe.Content.ReadFromJsonAsync<PushProbeDto>();
        Assert.NotNull(defaultDto);
        Assert.False(defaultDto!.FcmConfigured);
        Assert.False(defaultDto.FcmReachable);
        Assert.Equal("fcm_not_configured", defaultDto.Reason);

        // 2. Configured dispatcher: token registration, probe success, probe failure, token clear.
        var fake = new FakeReachablePushDispatcher();
        await using var custom = _factory.WithWebHostBuilder(b =>
        {
            b.ConfigureServices(services =>
            {
                services.RemoveAll<IPushDispatcher>();
                services.AddSingleton<IPushDispatcher>(fake);
            });
        });

        using var customAnon = custom.CreateClient();
        var auth2 = await customAnon.RegisterAsync();
        using var authed2 = TestFlows.ClientFor(custom, auth2);

        // Without a token yet -> no_push_token.
        var noTokRes = await authed2.PostAsync("/v1/push/probe", null);
        var noTok = await noTokRes.Content.ReadFromJsonAsync<PushProbeDto>();
        Assert.True(noTok!.FcmConfigured);
        Assert.False(noTok.FcmReachable);
        Assert.Equal("no_push_token", noTok.Reason);

        // Register token -> probe succeeds and returns probeId.
        var setTok = await authed2.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "fcm-tok-123" });
        Assert.Equal(HttpStatusCode.NoContent, setTok.StatusCode);

        var okProbeRes = await authed2.PostAsync("/v1/push/probe", null);
        var okProbe = await okProbeRes.Content.ReadFromJsonAsync<PushProbeDto>();
        Assert.True(okProbe!.FcmConfigured);
        Assert.True(okProbe.FcmReachable);
        Assert.False(string.IsNullOrWhiteSpace(okProbe.ProbeId));
        Assert.Single(fake.Probes);
        Assert.Equal("fcm-tok-123", fake.Probes[0].Token);

        // Simulate server->Google failure.
        fake.Succeed = false;
        var failProbeRes = await authed2.PostAsync("/v1/push/probe", null);
        var failProbe = await failProbeRes.Content.ReadFromJsonAsync<PushProbeDto>();
        Assert.True(failProbe!.FcmConfigured);
        Assert.False(failProbe.FcmReachable);
        Assert.Equal("server_fcm_unreachable", failProbe.Reason);
        Assert.Null(failProbe.ProbeId);

        // Clear token (e.g. switching to Direct / Intranet mode) -> no_push_token again.
        var clearTok = await authed2.PutAsJsonAsync("/v1/devices/me/push-token", new { token = (string?)null });
        Assert.Equal(HttpStatusCode.NoContent, clearTok.StatusCode);
        fake.Succeed = true;
        var clearedProbe = await (await authed2.PostAsync("/v1/push/probe", null)).Content.ReadFromJsonAsync<PushProbeDto>();
        Assert.False(clearedProbe!.FcmReachable);
        Assert.Equal("no_push_token", clearedProbe.Reason);
    }
}
