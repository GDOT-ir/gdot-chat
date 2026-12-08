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

    /// <summary>
    /// Adds a second ACTIVE device to <paramref name="first"/>'s account with a MIK-signed instant add
    /// (what QR linking / recovery-code approval end in) and logs it in by challenge.
    /// </summary>
    public static async Task<AuthResultDto> LinkSecondDeviceAsync<T>(WebApplicationFactory<T> host, AuthResultDto first)
        where T : class
    {
        var (acct, _) = HttpClientExtensions.KitFor(first.DeviceId);
        var phone = acct.NewPhone();
        var version = acct.Current!.List.Version + 1;
        var next = acct.SignMik(acct.Body(version, [.. acct.Carried(), acct.Entry(phone, acct.MikCert(phone), version)]));
        var r = await GdotChat.Tests.Identity.IdentityApi.SubmitAndAcceptAsync(host, acct, next, phone.Bundle(otks: 5));
        r.EnsureSuccessStatusCode();
        HttpClientExtensions.Remember(acct, phone);
        return await GdotChat.Tests.Identity.ChallengeKit.LoginAsync(host, phone);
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
