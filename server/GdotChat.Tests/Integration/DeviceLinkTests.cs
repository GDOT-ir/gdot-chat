using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
/// <summary>Multi-device prekeys per device, and the legacy link/password endpoints being gone (step 11).</summary>
public sealed class DeviceLinkTests
{
    private readonly GdotChatWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public DeviceLinkTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateClient();
    }

    [Fact]
    public async Task PreKeyBundle_PerDevice_FetchesDistinctBundles()
    {
        var username = TestData.UniqueUsername();
        var first = await _client.RegisterAsync(TestData.CreateRegisterRequest(username, oneTimePreKeyCount: 8));
        var second = await TestFlows.LinkSecondDeviceAsync(_factory, first);

        var caller = await _client.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 3));
        using var callerClient = _factory.CreateClient();
        callerClient.SetBearer(caller.AccessToken);

        var b1 = await callerClient.GetAsync(
            $"/v1/users/{first.UserId}/devices/{first.DeviceId}/prekey-bundle");
        b1.EnsureSuccessStatusCode();
        var bundle1 = await b1.Content.ReadFromJsonAsync<PreKeyBundleDto>();
        Assert.NotNull(bundle1);
        Assert.Equal(first.DeviceId, bundle1.DeviceId);

        var b2 = await callerClient.GetAsync(
            $"/v1/users/{second.UserId}/devices/{second.DeviceId}/prekey-bundle");
        b2.EnsureSuccessStatusCode();
        var bundle2 = await b2.Content.ReadFromJsonAsync<PreKeyBundleDto>();
        Assert.NotNull(bundle2);
        Assert.Equal(second.DeviceId, bundle2.DeviceId);
        Assert.NotEqual(bundle1.IdentityKeyPublicBase64, bundle2.IdentityKeyPublicBase64);

        // SEC-11: the unsigned per-user device listing no longer exists.
        Assert.Equal(HttpStatusCode.NotFound, (await callerClient.GetAsync($"/v1/users/{first.UserId}/devices")).StatusCode);
    }

    /// <summary>Step 11 cutover: the password and link-token endpoints no longer exist.</summary>
    [Theory]
    [InlineData("/v1/auth/register")]
    [InlineData("/v1/auth/login")]
    [InlineData("/v1/auth/login-new-device")]
    [InlineData("/v1/auth/device-link")]
    public async Task LegacyAuthEndpoints_AreGone(string path)
    {
        var response = await _client.PostAsJsonAsync(path, new { username = TestData.UniqueUsername(), password = "password-123" });
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task LegacyLinkTokenEndpoint_IsGone_ForAnAuthenticatedDevice()
    {
        var auth = await _client.RegisterAsync();
        using var c = TestFlows.ClientFor(_factory, auth);
        var response = await c.PostAsync("/v1/devices/link-tokens", null);
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }
}
