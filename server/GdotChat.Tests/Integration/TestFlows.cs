using System.Net.Http.Json;
using System.Text;
using GdotChat.Application.DTOs;
using Microsoft.AspNetCore.Mvc.Testing;

namespace GdotChat.Tests.Integration;

/// <summary>Small multi-step flows shared by the BUG-02 / SEC-04 suites (each creates its own data).</summary>
internal static class TestFlows
{
    public static HttpClient ClientFor<T>(WebApplicationFactory<T> host, AuthResultDto? auth = null)
        where T : class
    {
        var client = host.CreateClient();
        if (auth is not null) client.SetBearer(auth.AccessToken);
        return client;
    }

    /// <summary>Adds a second device to <paramref name="first"/>'s account via the link-token flow.</summary>
    public static async Task<AuthResultDto> LinkSecondDeviceAsync<T>(WebApplicationFactory<T> host, AuthResultDto first)
        where T : class
    {
        using var existing = ClientFor(host, first);
        var tokenResponse = await existing.PostAsync("/v1/devices/link-tokens", null);
        tokenResponse.EnsureSuccessStatusCode();
        var link = (await tokenResponse.Content.ReadFromJsonAsync<CreateDeviceLinkTokenResponse>())!;
        var (secondReq, _) = TestData.CreateRegisterRequestWithKeys(oneTimePreKeyCount: 5);
        using var anonymous = host.CreateClient();
        var redeem = await anonymous.PostAsJsonAsync(
            "/v1/auth/device-link",
            new RedeemDeviceLinkRequest(link.Token, secondReq.Device));
        redeem.EnsureSuccessStatusCode();
        return (await redeem.Content.ReadFromJsonAsync<AuthResultDto>())!;
    }

    public static Task<HttpResponseMessage> SendOpaqueAsync(HttpClient sender, AuthResultDto recipient, string text = "opaque") =>
        sender.PostAsJsonAsync(
            "/v1/messages",
            new SendMessageRequest(
                recipient.UserId,
                recipient.DeviceId,
                3,
                Convert.ToBase64String(Encoding.UTF8.GetBytes(text))));
}
