using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using Microsoft.AspNetCore.Hosting;

namespace GdotChat.Tests.Integration;

/// <summary>
/// BUG-02 end to end: a noisy sender who hits the per-device limit does not stop the conversation
/// for anyone else — the peer can still reply and read, and the noisy user's other device still sends.
/// </summary>
[Collection("Integration")]
public sealed class RateLimitPartitionE2ETests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public RateLimitPartitionE2ETests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task NoisyDevice_IsThrottled_EveryoneElseKeepsChatting()
    {
        using var host = _factory.WithWebHostBuilder(b => b.UseSetting("RateLimits:MessagesSendPermitLimit", "3"));
        using var anon = host.CreateClient();
        var alicePhone = await anon.RegisterAsync();
        var aliceTablet = await TestFlows.LinkSecondDeviceAsync(host, alicePhone);
        var bob = await anon.RegisterAsync();
        using var phone = TestFlows.ClientFor(host, alicePhone);
        using var tablet = TestFlows.ClientFor(host, aliceTablet);
        using var bobClient = TestFlows.ClientFor(host, bob);

        var accepted = 0;
        var throttled = 0;
        for (var i = 0; i < 6; i++)
        {
            using var r = await TestFlows.SendOpaqueAsync(phone, bob, $"phone-{i}");
            if (r.StatusCode == HttpStatusCode.TooManyRequests) throttled++;
            else { r.EnsureSuccessStatusCode(); accepted++; }
        }
        Assert.Equal(3, accepted);
        Assert.Equal(3, throttled);

        // Bob replies to both of Alice's devices; the tablet still sends.
        (await TestFlows.SendOpaqueAsync(bobClient, alicePhone, "bob->phone")).EnsureSuccessStatusCode();
        (await TestFlows.SendOpaqueAsync(bobClient, aliceTablet, "bob->tablet")).EnsureSuccessStatusCode();
        (await TestFlows.SendOpaqueAsync(tablet, bob, "tablet")).EnsureSuccessStatusCode();

        var pending = await bobClient.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending");
        Assert.NotNull(pending);
        Assert.Equal(4, pending.Count); // 3 from the phone + 1 from the tablet
        Assert.Equal(3, pending.Count(e => e.SenderDeviceId == alicePhone.DeviceId));
        Assert.Single(pending, e => e.SenderDeviceId == aliceTablet.DeviceId);
    }
}
