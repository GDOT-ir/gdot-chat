using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Identity;

internal static class IdentityApi
{
    public static Task<HttpResponseMessage> CreateAccountAsync(HttpClient c, CreateAccountRequest r) =>
        c.PostAsJsonAsync("/v1/accounts", r);

    public static Task<HttpResponseMessage> SubmitAsync(HttpClient c, Guid userId, SignedDeviceList s, params DeviceBundleDto[] added) =>
        c.PostAsJsonAsync($"/v1/accounts/{userId}/device-lists", new SubmitDeviceListRequest(KitAccount.B64(s), added));

    /// <summary>Registers a fresh MIK account with one phone and returns the kit (list v1 accepted).</summary>
    public static async Task<(KitAccount Account, KitDevice Phone)> RegisterAsync<T>(WebApplicationFactory<T> host) where T : class
    {
        var acct = new KitAccount();
        var (v1, phone) = acct.Genesis();
        using var c = host.CreateClient();
        var r = await CreateAccountAsync(c, acct.CreateRequest(v1, phone));
        Assert.Equal(HttpStatusCode.Created, r.StatusCode);
        acct.Accept(v1);
        return (acct, phone);
    }

    /// <summary>Submit and, on success, advance the kit's current list.</summary>
    public static async Task<HttpResponseMessage> SubmitAndAcceptAsync<T>(
        WebApplicationFactory<T> host, KitAccount acct, SignedDeviceList s, params DeviceBundleDto[] added) where T : class
    {
        using var c = host.CreateClient();
        var r = await SubmitAsync(c, acct.AccountId, s, added);
        if (r.IsSuccessStatusCode) acct.Accept(s);
        return r;
    }

    public static async Task<string> ErrorAsync(HttpResponseMessage r) =>
        (await r.Content.ReadFromJsonAsync<ErrorBody>())?.Error ?? "";

    public sealed record ErrorBody(string Error);

    public static AppDbContext Db(IServiceScope scope) => scope.ServiceProvider.GetRequiredService<AppDbContext>();

    /// <summary>A fresh MIK account's token via challenge login (KT and device-list reads need an authenticated caller).</summary>
    public static async Task<HttpClient> AuthedClientAsync<T>(WebApplicationFactory<T> host) where T : class
    {
        var (acct, phone) = await RegisterAsync(host);
        using var _ = acct;
        var auth = await ChallengeKit.LoginAsync(host, phone);
        return TestFlows.ClientFor(host, auth);
    }
}
