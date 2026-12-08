using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Security;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;

namespace GdotChat.Tests.Identity;

/// <summary>Challenge-response login helpers (Phase 1 step 6): what a real phone does, with knobs to break it.</summary>
internal static class ChallengeKit
{
    public static async Task<LoginChallengeDto> ChallengeAsync(HttpClient c, Guid deviceId)
    {
        var r = await c.PostAsJsonAsync("/v1/auth/challenge", new CreateChallengeRequest(deviceId));
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        return (await r.Content.ReadFromJsonAsync<LoginChallengeDto>())!;
    }

    public static byte[] Message(LoginChallengeDto ch, Guid deviceId, string? origin = null) =>
        LoginChallengeMessage.Build(Convert.FromBase64String(ch.NonceBase64), deviceId, origin ?? ch.Origin, ch.IssuedAtMs);

    /// <summary>Signs the challenge with <paramref name="identitySigner"/> (XEdDSA) and <paramref name="dskSigner"/> (P-256).</summary>
    public static VerifyChallengeRequest Signed(
        LoginChallengeDto ch,
        Guid deviceId,
        KitDevice identitySigner,
        KitDevice dskSigner,
        string? origin = null,
        Guid? claimDeviceId = null)
    {
        var msg = Message(ch, deviceId, origin);
        return new VerifyChallengeRequest(
            ch.ChallengeId,
            claimDeviceId ?? deviceId,
            ch.NonceBase64,
            Convert.ToBase64String(SignedPreKeySignature.Sign(identitySigner.IdentityPrivate, msg)),
            Convert.ToBase64String(dskSigner.SignP256(msg)));
    }

    public static Task<HttpResponseMessage> VerifyAsync(HttpClient c, VerifyChallengeRequest r) =>
        c.PostAsJsonAsync("/v1/auth/verify", r);

    /// <summary>Full honest login of a MIK device; returns its tokens.</summary>
    public static async Task<AuthResultDto> LoginAsync<T>(WebApplicationFactory<T> host, KitDevice phone) where T : class
    {
        using var c = host.CreateClient();
        return await LoginAsync(c, phone);
    }

    /// <summary>Same, on an existing client (any bearer on it is ignored by these anonymous endpoints).</summary>
    public static async Task<AuthResultDto> LoginAsync(HttpClient c, KitDevice phone)
    {
        var ch = await ChallengeAsync(c, phone.Id);
        var r = await VerifyAsync(c, Signed(ch, phone.Id, phone, phone));
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        return (await r.Content.ReadFromJsonAsync<AuthResultDto>())!;
    }

    public static HttpClient Authed<T>(WebApplicationFactory<T> host, AuthResultDto auth) where T : class =>
        TestFlows.ClientFor(host, auth);
}
