using System.Text.Json;
using GdotChat.Application.Identity;

namespace GdotChat.Tests.Identity;

public sealed class GroupMembershipCodecTests
{
    [Fact]
    public void GenesisBody_MatchesTheSharedVector()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "test-vectors", "identity", "group-membership-v1.json");
        var hex = JsonDocument.Parse(File.ReadAllText(path)).RootElement.GetProperty("genesisHex").GetString()!;
        var body = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            Guid.Parse("11111111-1111-4111-8111-111111111111"),
            1,
            new byte[32],
            GroupMembershipCodec.Op.Genesis,
            Guid.Parse("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
            Guid.Parse("dddddddd-dddd-4ddd-8ddd-dddddddddddd"),
            3,
            [
                new(Guid.Parse("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), GroupMembershipCodec.Role.Member, Mik(2)),
                new(Guid.Parse("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), GroupMembershipCodec.Role.Admin, Mik(1)),
            ],
            null,
            null,
            null));
        Assert.Equal(hex, Convert.ToHexString(body).ToLowerInvariant());
        var decoded = GroupMembershipCodec.Decode(body);
        Assert.Equal(2, decoded.Members!.Count);
        Assert.Equal(Guid.Parse("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), decoded.Members[0].UserId);
    }

    [Fact]
    public void Chain_RejectsNonAdmin_AndPromotesSuccessorOnLastAdminLeave()
    {
        var g = Guid.Parse("11111111-1111-4111-8111-111111111111");
        var a = Guid.Parse("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        var b = Guid.Parse("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
        var d = Guid.Parse("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
        var genesis = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            g, 1, new byte[32], GroupMembershipCodec.Op.Genesis, a, d, 1,
            [new(a, GroupMembershipCodec.Role.Admin, Mik(1)), new(b, GroupMembershipCodec.Role.Member, Mik(2))],
            null, null, null));
        var state = GroupMembershipChain.Apply(GroupMembershipChain.Empty(), GroupMembershipCodec.Decode(genesis), genesis);
        var leave = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            g, 2, state.LastHash, GroupMembershipCodec.Op.Leave, a, d, 1, null, a, null, b));
        var next = GroupMembershipChain.Apply(state, GroupMembershipCodec.Decode(leave), leave);
        Assert.Equal(GroupMembershipCodec.Role.Admin, next.Members.Single(m => m.UserId == b).Role);
        Assert.False(next.Members.Single(m => m.UserId == a).Active);
        var forged = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            g, 2, state.LastHash, GroupMembershipCodec.Op.Remove, b, d, 1, null, a, null, null));
        Assert.Throws<InvalidOperationException>(() => GroupMembershipChain.Apply(state, GroupMembershipCodec.Decode(forged), forged));
    }

    private static byte[] Mik(int n)
    {
        var b = new byte[32];
        for (var i = 0; i < 32; i++) b[i] = (byte)((n + i) & 0xff);
        return b;
    }
}
