using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class GroupChatTests
{
    private readonly HttpClient _client;
    private readonly GdotChatWebApplicationFactory _factory;

    public GroupChatTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateClient();
    }

    private static string RandomCipherB64(int n = 48) =>
        Convert.ToBase64String(RandomNumberGenerator.GetBytes(n));

    private async Task<(AuthResultDto Auth, HttpClient Client)> RegisterClientAsync()
    {
        var auth = await _client.RegisterAsync();
        var c = _factory.CreateClient();
        c.SetBearer(auth.AccessToken);
        return (auth, c);
    }

    [Fact]
    public async Task Create_Add_List_Remove_Leave_Flow()
    {
        var (admin, adminClient) = await RegisterClientAsync();
        var (m1, m1Client) = await RegisterClientAsync();
        var (m2, _) = await RegisterClientAsync();

        var group = await SignedGroup.CreateAsync(adminClient, admin, [m1, m2], Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
        Assert.Equal(3, group.MemberCount);
        Assert.Equal("admin", group.MyRole);

        var mine = await m1Client.GetFromJsonAsync<GroupListPageDto>("/v1/groups");
        Assert.Contains(mine!.Items, g => g.Id == group.Id);

        var members = await adminClient.GetFromJsonAsync<List<GroupMemberDto>>(
            $"/v1/groups/{group.Id}/members");
        Assert.Equal(3, members!.Count(m => m.LeftAt is null));

        var (m3, m3Client) = await RegisterClientAsync();
        var add = await SignedGroup.AddAsync(adminClient, admin, group.Id, m3);
        Assert.Equal(HttpStatusCode.NoContent, add.StatusCode);

        var remove = await SignedGroup.RemoveAsync(adminClient, admin, group.Id, m1.UserId);
        Assert.Equal(HttpStatusCode.NoContent, remove.StatusCode);

        // Removed member cannot list members
        var forbidden = await m1Client.GetAsync($"/v1/groups/{group.Id}/members");
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);

        var leave = await SignedGroup.LeaveAsync(m3Client, m3, group.Id);
        Assert.Equal(HttpStatusCode.NoContent, leave.StatusCode);
    }

    [Fact]
    public async Task Send_FansOut_ToMemberDevices_AndRejectsNonMember()
    {
        var (admin, adminClient) = await RegisterClientAsync();
        var (bob, bobClient) = await RegisterClientAsync();
        var (carol, carolClient) = await RegisterClientAsync();
        var (outsider, outsiderClient) = await RegisterClientAsync();

        var group = await SignedGroup.CreateAsync(adminClient, admin, [bob, carol]);

        var cipher = RandomCipherB64();
        var send = await adminClient.PostAsJsonAsync(
            $"/v1/groups/{group.Id}/messages",
            new SendGroupMessageRequest(4, cipher));
        send.EnsureSuccessStatusCode();
        var sent = (await send.Content.ReadFromJsonAsync<SendGroupMessageResponse>())!;
        Assert.Equal(2, sent.FanOutCount); // bob + carol devices (not admin's own)

        var bobPending = await bobClient.GetFromJsonAsync<List<MessageEnvelopeDto>>(
            "/v1/messages/pending?limit=20");
        Assert.Contains(bobPending!, e => e.GroupId == group.Id && e.MessageType == 4);

        var reject = await outsiderClient.PostAsJsonAsync(
            $"/v1/groups/{group.Id}/messages",
            new SendGroupMessageRequest(4, RandomCipherB64()));
        Assert.Equal(HttpStatusCode.Forbidden, reject.StatusCode);

        // After remove, bob cannot send; new message not delivered to bob
        (await SignedGroup.RemoveAsync(adminClient, admin, group.Id, bob.UserId)).EnsureSuccessStatusCode();

        var bobSend = await bobClient.PostAsJsonAsync(
            $"/v1/groups/{group.Id}/messages",
            new SendGroupMessageRequest(4, RandomCipherB64()));
        Assert.Equal(HttpStatusCode.Forbidden, bobSend.StatusCode);

        // Ack prior bob envelopes then send new from admin — bob should not receive
        foreach (var e in bobPending!.Where(e => e.GroupId == group.Id))
            await bobClient.PostAsync($"/v1/messages/{e.Id}/ack", null);

        var send2 = await adminClient.PostAsJsonAsync(
            $"/v1/groups/{group.Id}/messages",
            new SendGroupMessageRequest(4, RandomCipherB64()));
        send2.EnsureSuccessStatusCode();
        var after = await bobClient.GetFromJsonAsync<List<MessageEnvelopeDto>>(
            "/v1/messages/pending?limit=20");
        Assert.DoesNotContain(after!, e => e.GroupId == group.Id && e.MessageType == 4);
    }

    [Fact]
    public async Task ReAdd_Member_CanReceiveAgain()
    {
        var (admin, adminClient) = await RegisterClientAsync();
        var (bob, bobClient) = await RegisterClientAsync();

        var group = await SignedGroup.CreateAsync(adminClient, admin, [bob]);

        (await SignedGroup.RemoveAsync(adminClient, admin, group.Id, bob.UserId)).EnsureSuccessStatusCode();
        (await SignedGroup.AddAsync(adminClient, admin, group.Id, bob)).EnsureSuccessStatusCode();

        var send = await adminClient.PostAsJsonAsync(
            $"/v1/groups/{group.Id}/messages",
            new SendGroupMessageRequest(4, RandomCipherB64()));
        send.EnsureSuccessStatusCode();

        var pending = await bobClient.GetFromJsonAsync<List<MessageEnvelopeDto>>(
            "/v1/messages/pending?limit=20");
        Assert.Contains(pending!, e => e.GroupId == group.Id);
    }


    [Fact]
    public async Task MultiDevice_Member_ReceivesOnAllDevices()
    {
        var (admin, adminClient) = await RegisterClientAsync();

        var username = TestData.UniqueUsername();
        var (regReq, _) = TestData.CreateRegisterRequestWithKeys(username, oneTimePreKeyCount: 5);
        var bob1 = await _client.RegisterAsync(regReq);
        var bob1Client = _factory.CreateClient();
        bob1Client.SetBearer(bob1.AccessToken);

        var bob2 = await TestFlows.LinkSecondDeviceAsync(_factory, bob1);
        var bob2Client = _factory.CreateClient();
        bob2Client.SetBearer(bob2.AccessToken);

        var group = await SignedGroup.CreateAsync(adminClient, admin, [bob1]);

        var sent = (await (await adminClient.PostAsJsonAsync(
            $"/v1/groups/{group.Id}/messages",
            new SendGroupMessageRequest(4, RandomCipherB64()))).Content
            .ReadFromJsonAsync<SendGroupMessageResponse>())!;
        Assert.Equal(2, sent.FanOutCount);

        var p1 = await bob1Client.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending?limit=20");
        var p2 = await bob2Client.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending?limit=20");
        Assert.Contains(p1!, e => e.GroupId == group.Id);
        Assert.Contains(p2!, e => e.GroupId == group.Id);
    }

    [Fact]
    public async Task Cap_Allows_AddUnderDefaultLimit()
    {
        var (admin, adminClient) = await RegisterClientAsync();
        var (a, _) = await RegisterClientAsync();
        var (b, _) = await RegisterClientAsync();
        var (c, _) = await RegisterClientAsync();

        // Temporarily not overriding max — just ensure create with many distinct users works under 256.
        var group = await SignedGroup.CreateAsync(adminClient, admin, [a, b]);
        Assert.Equal(3, group.MemberCount);
        var add = await SignedGroup.AddAsync(adminClient, admin, group.Id, c);
        Assert.Equal(HttpStatusCode.NoContent, add.StatusCode);
    }

    [Fact]
    public async Task Create_WithoutSignature_IsRejected()
    {
        var (_, adminClient) = await RegisterClientAsync();
        var res = await adminClient.PostAsJsonAsync("/v1/groups", new CreateGroupRequest([], null));
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
    }
}
