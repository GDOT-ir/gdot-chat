using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Services;
using GdotChat.Domain.Exceptions;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Phase 3 round 2: the server only changes group membership for a valid signed statement.
/// Every test registers its own users and creates its own group.
/// </summary>
[Collection("Integration")]
public sealed class SignedGroupMembershipTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public SignedGroupMembershipTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private async Task<(AuthResultDto Auth, HttpClient Client)> UserAsync()
    {
        using var anon = _factory.CreateClient();
        var auth = await anon.RegisterAsync();
        var c = _factory.CreateClient();
        c.SetBearer(auth.AccessToken);
        return (auth, c);
    }

    private static async Task<List<GroupMemberDto>> ActiveAsync(HttpClient c, Guid groupId) =>
        (await c.GetFromJsonAsync<List<GroupMemberDto>>($"/v1/groups/{groupId}/members"))!.Where(m => m.LeftAt is null).ToList();

    private static async Task<int> EpochAsync(HttpClient c, Guid groupId) =>
        (await c.GetFromJsonAsync<List<GroupMembershipOpDto>>($"/v1/groups/{groupId}/membership"))!.Max(o => o.Epoch);

    [Fact]
    public async Task Add_Remove_Leave_WithoutSignature_AreRejected_AndChangeNothing()
    {
        var (admin, adminClient) = await UserAsync();
        var (m1, m1Client) = await UserAsync();
        var (m2, _) = await UserAsync();
        var group = await SignedGroup.CreateAsync(adminClient, admin, [m1]);

        var add = await adminClient.PostAsJsonAsync($"/v1/groups/{group.Id}/members", new AddGroupMembersRequest([m2.UserId]));
        Assert.Equal(HttpStatusCode.BadRequest, add.StatusCode);
        var remove = await adminClient.PostAsJsonAsync($"/v1/groups/{group.Id}/members/remove", new RemoveGroupMemberRequest(m1.UserId));
        Assert.Equal(HttpStatusCode.BadRequest, remove.StatusCode);
        var leave = await m1Client.PostAsJsonAsync($"/v1/groups/{group.Id}/leave", new LeaveGroupRequest(null));
        Assert.Equal(HttpStatusCode.BadRequest, leave.StatusCode);

        Assert.Equal(2, (await ActiveAsync(adminClient, group.Id)).Count);
        Assert.Equal(1, await EpochAsync(adminClient, group.Id));
    }

    [Fact]
    public async Task Add_Remove_Leave_WithBadSignature_AreRejected_AndChangeNothing()
    {
        var (admin, adminClient) = await UserAsync();
        var (m1, m1Client) = await UserAsync();
        var (m2, _) = await UserAsync();
        var group = await SignedGroup.CreateAsync(adminClient, admin, [m1]);

        var addEnv = await SignedGroup.SignChangeAsync(adminClient, admin, group.Id, GroupMembershipCodec.Op.Add, m2.UserId, m2, null);
        var add = await adminClient.PostAsJsonAsync($"/v1/groups/{group.Id}/members", new AddGroupMembersRequest([m2.UserId], [SignedGroup.Corrupt(addEnv)]));
        Assert.Equal(HttpStatusCode.BadRequest, add.StatusCode);

        var rmEnv = await SignedGroup.SignChangeAsync(adminClient, admin, group.Id, GroupMembershipCodec.Op.Remove, m1.UserId, null, null);
        var remove = await adminClient.PostAsJsonAsync($"/v1/groups/{group.Id}/members/remove", new RemoveGroupMemberRequest(m1.UserId, SignedGroup.Corrupt(rmEnv)));
        Assert.Equal(HttpStatusCode.BadRequest, remove.StatusCode);

        var leaveEnv = await SignedGroup.SignChangeAsync(m1Client, m1, group.Id, GroupMembershipCodec.Op.Leave, m1.UserId, null, null);
        var leave = await m1Client.PostAsJsonAsync($"/v1/groups/{group.Id}/leave", new LeaveGroupRequest(SignedGroup.Corrupt(leaveEnv)));
        Assert.Equal(HttpStatusCode.BadRequest, leave.StatusCode);

        // A member (not admin) signing an add with a valid signature is refused too.
        var byMember = await SignedGroup.SignChangeAsync(m1Client, m1, group.Id, GroupMembershipCodec.Op.Add, m2.UserId, m2, null);
        var memberAdd = await m1Client.PostAsJsonAsync($"/v1/groups/{group.Id}/members", new AddGroupMembersRequest([m2.UserId], [byMember]));
        Assert.False(memberAdd.IsSuccessStatusCode);

        Assert.Equal(2, (await ActiveAsync(adminClient, group.Id)).Count);
        Assert.Equal(1, await EpochAsync(adminClient, group.Id));
    }

    [Fact]
    public async Task MultiAdd_ChainedStatements_AllApply_AndABrokenBatchAppliesNone()
    {
        var (admin, adminClient) = await UserAsync();
        var (m1, _) = await UserAsync();
        var (m2, _) = await UserAsync();
        var (m3, _) = await UserAsync();
        var (m4, _) = await UserAsync();
        var group = await SignedGroup.CreateAsync(adminClient, admin, [m1]);
        var ops = await adminClient.GetFromJsonAsync<List<GroupMembershipOpDto>>($"/v1/groups/{group.Id}/membership");
        var genesis = Convert.FromBase64String(ops![0].BodyBase64);

        var first = SignedGroup.SignAfter(admin, group.Id, genesis, 1, GroupMembershipCodec.Op.Add, m2.UserId, m2, null);
        var second = SignedGroup.SignAfter(admin, group.Id, SignedGroup.BodyOf(first), 2, GroupMembershipCodec.Op.Add, m3.UserId, m3, null);
        var ok = await adminClient.PostAsJsonAsync($"/v1/groups/{group.Id}/members", new AddGroupMembersRequest([m2.UserId, m3.UserId], [first, second]));
        Assert.Equal(HttpStatusCode.NoContent, ok.StatusCode);
        Assert.Equal(4, (await ActiveAsync(adminClient, group.Id)).Count);
        Assert.Equal(3, await EpochAsync(adminClient, group.Id));

        // Two statements that both claim epoch 4 (not chained): the batch is refused as a whole.
        var (m5, _) = await UserAsync();
        var lastBody = SignedGroup.BodyOf(second);
        var a = SignedGroup.SignAfter(admin, group.Id, lastBody, 3, GroupMembershipCodec.Op.Add, m4.UserId, m4, null);
        var b = SignedGroup.SignAfter(admin, group.Id, lastBody, 3, GroupMembershipCodec.Op.Add, m5.UserId, m5, null);
        var bad = await adminClient.PostAsJsonAsync($"/v1/groups/{group.Id}/members", new AddGroupMembersRequest([m4.UserId, m5.UserId], [a, b]));
        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
        Assert.Equal(4, (await ActiveAsync(adminClient, group.Id)).Count);
        Assert.Equal(3, await EpochAsync(adminClient, group.Id));
    }

    [Fact]
    public async Task LastAdmin_Leave_NeedsASuccessor_WhoBecomesAdmin()
    {
        var (admin, adminClient) = await UserAsync();
        var (m1, m1Client) = await UserAsync();
        var group = await SignedGroup.CreateAsync(adminClient, admin, [m1]);

        var noSuccessor = await SignedGroup.LeaveAsync(adminClient, admin, group.Id);
        Assert.False(noSuccessor.IsSuccessStatusCode);
        Assert.Equal(2, (await ActiveAsync(adminClient, group.Id)).Count);

        var withSuccessor = await SignedGroup.LeaveAsync(adminClient, admin, group.Id, m1.UserId);
        Assert.Equal(HttpStatusCode.NoContent, withSuccessor.StatusCode);
        var left = await ActiveAsync(m1Client, group.Id);
        Assert.Single(left);
        Assert.Equal("admin", left[0].Role);
    }

    [Fact]
    public async Task OnlyMember_CanLeave_WithoutSuccessor()
    {
        var (admin, adminClient) = await UserAsync();
        var group = await SignedGroup.CreateAsync(adminClient, admin, []);
        var leave = await SignedGroup.LeaveAsync(adminClient, admin, group.Id);
        Assert.Equal(HttpStatusCode.NoContent, leave.StatusCode);
    }

    [Fact]
    public async Task Signer_RemovedFromItsDeviceListSince_IsRejected_EvenNamingAnOldVersion()
    {
        var (admin, adminClient) = await UserAsync();
        var (m1, _) = await UserAsync();
        var (m2, _) = await UserAsync();
        var group = await SignedGroup.CreateAsync(adminClient, admin, [m1]);
        var (acct, _) = HttpClientExtensions.KitFor(admin.DeviceId);

        // v2: the admin account gets a second phone.
        var second = acct.NewPhone();
        var v2 = acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(second, acct.MikCert(second), 2)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, second.Bundle())).StatusCode);

        var ops = await adminClient.GetFromJsonAsync<List<GroupMembershipOpDto>>($"/v1/groups/{group.Id}/membership");
        var genesis = Convert.FromBase64String(ops![0].BodyBase64);
        var (m2Acct, _) = HttpClientExtensions.KitFor(m2.DeviceId);
        var body = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            group.Id, 2, GroupMembershipCodec.Hash(genesis), GroupMembershipCodec.Op.Add,
            admin.UserId, second.Id, 2u, null, m2.UserId, m2Acct.MikPublic, null));
        var env = SignedGroup.Envelope(second, body);

        using (var scope = _factory.Services.CreateScope())
        {
            var authority = new GroupMembershipAuthority(
                scope.ServiceProvider.GetRequiredService<DbContext>(),
                scope.ServiceProvider.GetRequiredService<IdentityClock>());
            var ok = await authority.VerifyNextAsync(group.Id, env, CancellationToken.None);
            Assert.Equal(2, ok.Op.Epoch); // valid while the phone is on the list
        }

        // v3: that phone is revoked. The same statement (still naming v2) must now be refused.
        var v3 = acct.SignMik(acct.Body(3, acct.Carried(second.Id), [new RemovedDevice(second.Id, RemovalReason.REVOKE)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3)).StatusCode);
        using (var scope = _factory.Services.CreateScope())
        {
            var authority = new GroupMembershipAuthority(
                scope.ServiceProvider.GetRequiredService<DbContext>(),
                scope.ServiceProvider.GetRequiredService<IdentityClock>());
            await Assert.ThrowsAsync<GroupForbiddenException>(() => authority.VerifyNextAsync(group.Id, env, CancellationToken.None));
        }
        second.Dispose();
    }
}
