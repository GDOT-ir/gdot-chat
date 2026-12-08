using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Tests.Identity;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Test-only registration shape (the password endpoints are gone since the step-11 cutover). The
/// password is ignored; the device keys are reused for a real MIK account + challenge login.
/// </summary>
internal sealed record RegisterRequest(string Username, string Password, RegisterDeviceRequest Device);

internal sealed record RegisterDeviceRequest(
    string DeviceName,
    int RegistrationId,
    string IdentityKeyPublicBase64,
    SignedPreKeyDto SignedPreKey,
    IReadOnlyList<OneTimePreKeyDto> OneTimePreKeys);

internal static class HttpClientExtensions
{
    /// <summary>Kit account + phone per registered device (so flows can add devices with the MIK later).</summary>
    private static readonly ConcurrentDictionary<Guid, (KitAccount Account, KitDevice Phone)> Registered = new();

    public static (KitAccount Account, KitDevice Phone) KitFor(Guid deviceId) =>
        Registered.TryGetValue(deviceId, out var k) ? k : throw new InvalidOperationException($"device {deviceId} was not registered by the test helpers");

    internal static void Remember(KitAccount account, KitDevice phone) => Registered[phone.Id] = (account, phone);

    /// <summary>
    /// Generic registration used by most suites: a MIK account (signed list v1) for the request's
    /// username and device keys, then a challenge login — exactly what the app does since step 11.
    /// </summary>
    public static async Task<AuthResultDto> RegisterAsync(
        this HttpClient client,
        RegisterRequest? request = null)
    {
        request ??= TestData.CreateRegisterRequest();
        var priv = TestData.IdentityPrivateFor(request.Device.IdentityKeyPublicBase64);
        var phone = new KitDevice(priv, Convert.FromBase64String(request.Device.IdentityKeyPublicBase64), request.Device.RegistrationId);
        var acct = new KitAccount();
        acct.Phones.Add(phone);
        var v1 = acct.SignMik(acct.Body(1, [acct.Entry(phone, acct.MikCert(phone), 1)]));
        var bundle = new DeviceBundleDto(phone.Id, request.Device.RegistrationId, request.Device.SignedPreKey, request.Device.OneTimePreKeys);
        var created = await IdentityApi.CreateAccountAsync(client, new CreateAccountRequest(request.Username, KitAccount.B64(v1), bundle));
        if (created.StatusCode != HttpStatusCode.Created)
            throw new HttpRequestException($"register failed: {(int)created.StatusCode} {await created.Content.ReadAsStringAsync()}", null, created.StatusCode);
        acct.Accept(v1);
        Remember(acct, phone);
        return await ChallengeKit.LoginAsync(client, phone);
    }

    public static void SetBearer(this HttpClient client, string accessToken) =>
        client.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", accessToken);
}
