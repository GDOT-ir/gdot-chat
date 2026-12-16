using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Services;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Round 2b: the test-only withholding hook (used by server-e2e) hides membership statements from
/// one viewer only, and resets. Fresh users and group per test.
/// </summary>
[Collection("Integration")]
public sealed class SignedGroupMembershipHideTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public SignedGroupMembershipHideTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private async Task<(AuthResultDto Auth, HttpClient Client)> UserAsync()
    {
        using var anon = _factory.CreateClient();
        var auth = await anon.RegisterAsync();
        var c = _factory.CreateClient();
        c.SetBearer(auth.AccessToken);
        return (auth, c);
    }

    [Fact]
    public async Task HideHook_LimitsOneViewer_AndResets()
    {
        var (admin, adminClient) = await UserAsync();
        var (m1, m1Client) = await UserAsync();
        var (m2, _) = await UserAsync();
        var group = await SignedGroup.CreateAsync(adminClient, admin, [m1]);
        Assert.Equal(HttpStatusCode.NoContent, (await SignedGroup.AddAsync(adminClient, admin, group.Id, m2)).StatusCode);

        var hook = _factory.Services.GetRequiredService<GroupMembershipHideHook>();
        hook.Hide(group.Id, m1.UserId, 1);
        try
        {
            var forM1 = await m1Client.GetFromJsonAsync<List<GroupMembershipOpDto>>($"/v1/groups/{group.Id}/membership");
            var forAdmin = await adminClient.GetFromJsonAsync<List<GroupMembershipOpDto>>($"/v1/groups/{group.Id}/membership");
            Assert.Equal([1], forM1!.Select(o => o.Epoch));
            Assert.Equal([1, 2], forAdmin!.Select(o => o.Epoch));
        }
        finally
        {
            hook.Reset(group.Id, m1.UserId);
        }
        var after = await m1Client.GetFromJsonAsync<List<GroupMembershipOpDto>>($"/v1/groups/{group.Id}/membership");
        Assert.Equal(2, after!.Count);
    }
}
