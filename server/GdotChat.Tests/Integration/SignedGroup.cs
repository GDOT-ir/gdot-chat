using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Tests.Identity;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Signs group membership with the device key remembered by <see cref="HttpClientExtensions.RegisterAsync"/>.
/// </summary>
internal static class SignedGroup
{
    public static async Task<GroupSummaryDto> CreateAsync(
        HttpClient client,
        AuthResultDto admin,
        IReadOnlyList<AuthResultDto> members,
        string? meta = null)
    {
        var res = await client.PostAsJsonAsync("/v1/groups", CreateRequest(admin, members, meta));
        if (!res.IsSuccessStatusCode)
            throw new HttpRequestException(await res.Content.ReadAsStringAsync(), null, res.StatusCode);
        return (await res.Content.ReadFromJsonAsync<GroupSummaryDto>())!;
    }

    public static CreateGroupRequest CreateRequest(AuthResultDto admin, IReadOnlyList<AuthResultDto> members, string? meta)
    {
        var (acct, phone) = HttpClientExtensions.KitFor(admin.DeviceId);
        var pins = members.Select(m =>
        {
            var (ma, _) = HttpClientExtensions.KitFor(m.DeviceId);
            return (m.UserId, ma.MikPublic);
        }).ToList();
        return FromKits(acct, phone, pins, meta);
    }

    public static CreateGroupRequest FromKits(KitAccount admin, KitDevice phone, IReadOnlyList<(Guid UserId, byte[] Mik)> members, string? meta)
    {
        var pins = new List<GroupMembershipCodec.MemberPin>
        {
            new(admin.AccountId, GroupMembershipCodec.Role.Admin, admin.MikPublic),
        };
        foreach (var m in members)
            pins.Add(new GroupMembershipCodec.MemberPin(m.UserId, GroupMembershipCodec.Role.Member, m.Mik));
        var body = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            Guid.NewGuid(), 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            admin.AccountId, phone.Id, (uint)admin.Current!.List.Version,
            pins, null, null, null));
        return new CreateGroupRequest(members.Select(m => m.UserId).ToList(), meta, Envelope(phone, body));
    }

    public static async Task<HttpResponseMessage> AddAsync(HttpClient client, AuthResultDto admin, Guid groupId, AuthResultDto subject)
    {
        var env = await SignChangeAsync(client, admin, groupId, GroupMembershipCodec.Op.Add, subject.UserId, subject, null);
        return await client.PostAsJsonAsync($"/v1/groups/{groupId}/members", new AddGroupMembersRequest([subject.UserId], [env]));
    }

    public static async Task<HttpResponseMessage> RemoveAsync(HttpClient client, AuthResultDto admin, Guid groupId, Guid subjectUserId)
    {
        var env = await SignChangeAsync(client, admin, groupId, GroupMembershipCodec.Op.Remove, subjectUserId, null, null);
        return await client.PostAsJsonAsync($"/v1/groups/{groupId}/members/remove", new RemoveGroupMemberRequest(subjectUserId, env));
    }

    public static async Task<HttpResponseMessage> LeaveAsync(HttpClient client, AuthResultDto member, Guid groupId, Guid? successorUserId = null)
    {
        var env = await SignChangeAsync(client, member, groupId, GroupMembershipCodec.Op.Leave, member.UserId, null, successorUserId);
        return await client.PostAsJsonAsync($"/v1/groups/{groupId}/leave", new LeaveGroupRequest(env));
    }

    public static async Task<string> SignChangeAsync(
        HttpClient client,
        AuthResultDto signer,
        Guid groupId,
        GroupMembershipCodec.Op op,
        Guid subjectUserId,
        AuthResultDto? subject,
        Guid? successor)
    {
        var ops = await client.GetFromJsonAsync<List<GroupMembershipOpDto>>($"/v1/groups/{groupId}/membership")
            ?? throw new InvalidOperationException("no membership");
        var last = ops.OrderBy(o => o.Epoch).Last();
        return SignAfter(signer, groupId, Convert.FromBase64String(last.BodyBase64), last.Epoch, op, subjectUserId, subject, successor);
    }

    /// <summary>Signs the statement that follows <c>prevBody</c> (epoch <c>prevEpoch</c> + 1), without asking the server.</summary>
    public static string SignAfter(
        AuthResultDto signer,
        Guid groupId,
        byte[] prevBody,
        int prevEpoch,
        GroupMembershipCodec.Op op,
        Guid subjectUserId,
        AuthResultDto? subject,
        Guid? successor,
        KitDevice? signWith = null)
    {
        var (acct, phone) = HttpClientExtensions.KitFor(signer.DeviceId);
        byte[]? mik = null;
        if (subject is not null)
        {
            var (subjectAcct, _) = HttpClientExtensions.KitFor(subject.DeviceId);
            mik = subjectAcct.MikPublic;
        }
        var body = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, prevEpoch + 1, GroupMembershipCodec.Hash(prevBody), op,
            signer.UserId, signer.DeviceId, (uint)acct.Current!.List.Version,
            null, subjectUserId, mik, successor));
        return Envelope(signWith ?? phone, body);
    }

    /// <summary>Body of a signed envelope (to chain the next statement locally).</summary>
    public static byte[] BodyOf(string envelopeBase64)
    {
        var raw = Convert.FromBase64String(envelopeBase64);
        var len = (int)System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(raw);
        return raw.AsSpan(4, len).ToArray();
    }

    /// <summary>The same envelope with one signature byte flipped.</summary>
    public static string Corrupt(string envelopeBase64)
    {
        var raw = Convert.FromBase64String(envelopeBase64);
        raw[^1] ^= 0xFF;
        return Convert.ToBase64String(raw);
    }

    public static string Envelope(KitDevice phone, byte[] body)
    {
        var sig = phone.SignP256(GroupMembershipCodec.SigMessage(body));
        var raw = new byte[4 + body.Length + 64];
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(raw, (uint)body.Length);
        body.CopyTo(raw, 4);
        sig.CopyTo(raw, 4 + body.Length);
        return Convert.ToBase64String(raw);
    }
}
