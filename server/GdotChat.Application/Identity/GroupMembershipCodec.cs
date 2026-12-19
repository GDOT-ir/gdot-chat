using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace GdotChat.Application.Identity;

/// <summary>
/// Canonical group-membership body. Byte-for-byte mirror of <c>lib/identity/group-membership.ts</c>.
/// There is no promote or demote op: the app has no role-change action. The only role change is
/// the successor inside a last-admin leave.
/// Round 9 Phase 9b: additive Version 2 carries optional UTF-8 <c>ServerDomain</c> per member/subject
/// for Home-Server Anchored federated groups while keeping Version 1 100% byte-for-byte compatible.
/// </summary>
public static class GroupMembershipCodec
{
    public const byte Version = 1;
    public const byte Version2 = 2;
    public const int MaxMembers = 256;
    public const int MaxServerDomainBytes = 253;
    public const string DomainHash = "gdot/gm/v1";
    public const string DomainSig = "gdot/gm-sig/v1";

    public enum Op : byte { Genesis = 1, Add = 2, Remove = 3, Leave = 4, Rejoin = 5 }
    public enum Role : byte { Admin = 1, Member = 2 }

    public sealed record MemberPin(Guid UserId, Role Role, byte[] Mik, string? ServerDomain = null);

    public sealed record Body(
        Guid GroupId,
        int Epoch,
        byte[] PrevHash,
        Op Op,
        Guid SignerUserId,
        Guid SignerDeviceId,
        uint SignerListVersion,
        IReadOnlyList<MemberPin>? Members,
        Guid? SubjectUserId,
        byte[]? SubjectMik,
        Guid? SuccessorUserId,
        string? SubjectServerDomain = null);

    public static byte[] Hash(byte[] body)
    {
        var prefix = Encoding.ASCII.GetBytes(DomainHash);
        var buf = new byte[prefix.Length + body.Length];
        prefix.CopyTo(buf, 0);
        body.CopyTo(buf, prefix.Length);
        return SHA256.HashData(buf);
    }

    public static byte[] SigMessage(byte[] body)
    {
        var hash = Hash(body);
        var prefix = Encoding.ASCII.GetBytes(DomainSig);
        var buf = new byte[prefix.Length + hash.Length];
        prefix.CopyTo(buf, 0);
        hash.CopyTo(buf, prefix.Length);
        return buf;
    }

    private static string? NormalizeOptionalDomain(string? domain)
    {
        if (string.IsNullOrWhiteSpace(domain)) return null;
        var d = domain.Trim().ToLowerInvariant();
        var bytes = Encoding.UTF8.GetBytes(d);
        if (bytes.Length > MaxServerDomainBytes)
            throw new InvalidOperationException("serverDomain");
        return d;
    }

    public static byte[] Encode(Body op)
    {
        using var ms = new MemoryStream();
        void U8(byte v) => ms.WriteByte(v);
        void U16(ushort v) { Span<byte> b = stackalloc byte[2]; BinaryPrimitives.WriteUInt16BigEndian(b, v); ms.Write(b); }
        void U32(uint v) { Span<byte> b = stackalloc byte[4]; BinaryPrimitives.WriteUInt32BigEndian(b, v); ms.Write(b); }
        void Raw(byte[] b) => ms.Write(b);
        void GuidB(Guid g) => Raw(DeviceListCodec.GuidToBytes(g));
        void DomainStr(string? domain)
        {
            var norm = NormalizeOptionalDomain(domain);
            if (norm is null) { U16(0); return; }
            var bytes = Encoding.UTF8.GetBytes(norm);
            U16((ushort)bytes.Length);
            Raw(bytes);
        }

        if (op.Epoch < 1) throw new InvalidOperationException("epoch");
        if (op.PrevHash.Length != 32) throw new InvalidOperationException("prevHash");

        var useV2 = !string.IsNullOrWhiteSpace(op.SubjectServerDomain)
            || (op.Members?.Any(m => !string.IsNullOrWhiteSpace(m.ServerDomain)) ?? false);

        U8(useV2 ? Version2 : Version);
        GuidB(op.GroupId);
        U32((uint)op.Epoch);
        Raw(op.PrevHash);
        U8((byte)op.Op);
        GuidB(op.SignerUserId);
        GuidB(op.SignerDeviceId);
        U32(op.SignerListVersion);
        switch (op.Op)
        {
            case Op.Genesis:
            {
                var members = (op.Members ?? throw new InvalidOperationException("members"))
                    .OrderBy(m => DeviceListCodec.GuidToBytes(m.UserId), Comparer<byte[]>.Create((a, b) => a.AsSpan().SequenceCompareTo(b)))
                    .ToList();
                if (members.Count < 1 || members.Count > MaxMembers) throw new InvalidOperationException("count");
                U16((ushort)members.Count);
                byte[]? prev = null;
                foreach (var m in members)
                {
                    var id = DeviceListCodec.GuidToBytes(m.UserId);
                    if (prev is not null && prev.AsSpan().SequenceEqual(id)) throw new InvalidOperationException("duplicate");
                    if (m.Mik.Length != 32) throw new InvalidOperationException("mik");
                    prev = id;
                    Raw(id);
                    U8((byte)m.Role);
                    Raw(m.Mik);
                    if (useV2) DomainStr(m.ServerDomain);
                }
                break;
            }
            case Op.Add or Op.Rejoin:
                GuidB(op.SubjectUserId ?? throw new InvalidOperationException("subject"));
                Raw(op.SubjectMik ?? throw new InvalidOperationException("mik"));
                if (useV2) DomainStr(op.SubjectServerDomain);
                break;
            case Op.Remove:
                GuidB(op.SubjectUserId ?? throw new InvalidOperationException("subject"));
                break;
            case Op.Leave:
                GuidB(op.SubjectUserId ?? throw new InvalidOperationException("subject"));
                if (op.SuccessorUserId is { } s) { U8(1); GuidB(s); } else U8(0);
                break;
            default:
                throw new InvalidOperationException("op");
        }
        return ms.ToArray();
    }

    public static Body Decode(byte[] raw)
    {
        var o = 0;
        byte[] Take(int n)
        {
            if (o + n > raw.Length) throw new InvalidOperationException("truncated");
            var s = raw[o..(o + n)];
            o += n;
            return s;
        }
        byte U8() => Take(1)[0];
        ushort U16() => BinaryPrimitives.ReadUInt16BigEndian(Take(2));
        uint U32() => BinaryPrimitives.ReadUInt32BigEndian(Take(4));
        Guid G() => DeviceListCodec.BytesToGuid(Take(16));
        string? DomainStr()
        {
            var len = U16();
            if (len == 0) return null;
            if (len > MaxServerDomainBytes) throw new InvalidOperationException("serverDomain");
            return Encoding.UTF8.GetString(Take(len)).Trim().ToLowerInvariant();
        }

        var v = U8();
        if (v != Version && v != Version2) throw new InvalidOperationException("version");
        var isV2 = v == Version2;
        var groupId = G();
        var epoch = (int)U32();
        if (epoch < 1) throw new InvalidOperationException("epoch");
        var prev = Take(32);
        var op = (Op)U8();
        var signer = G();
        var device = G();
        var ver = U32();
        List<MemberPin>? members = null;
        Guid? subject = null, successor = null;
        byte[]? mik = null;
        string? subjectDomain = null;
        switch (op)
        {
            case Op.Genesis:
                var count = U16();
                if (count < 1 || count > MaxMembers) throw new InvalidOperationException("count");
                members = new List<MemberPin>(count);
                byte[]? prevId = null;
                for (var i = 0; i < count; i++)
                {
                    var idBytes = Take(16);
                    if (prevId is not null && prevId.AsSpan().SequenceCompareTo(idBytes) >= 0)
                        throw new InvalidOperationException("order");
                    prevId = idBytes;
                    var role = (Role)U8();
                    if (role is not (Role.Admin or Role.Member)) throw new InvalidOperationException("role");
                    var memberMik = Take(32);
                    var memberDomain = isV2 ? DomainStr() : null;
                    members.Add(new MemberPin(DeviceListCodec.BytesToGuid(idBytes), role, memberMik, memberDomain));
                }
                break;
            case Op.Add or Op.Rejoin:
                subject = G();
                mik = Take(32);
                subjectDomain = isV2 ? DomainStr() : null;
                break;
            case Op.Remove:
                subject = G();
                break;
            case Op.Leave:
                subject = G();
                var has = U8();
                if (has == 1) successor = G();
                else if (has != 0) throw new InvalidOperationException("successor");
                break;
            default:
                throw new InvalidOperationException("op");
        }
        if (o != raw.Length) throw new InvalidOperationException("trailing");
        return new Body(groupId, epoch, prev, op, signer, device, ver, members, subject, mik, successor, subjectDomain);
    }

    public static (byte[] Body, byte[] Signature) DecodeSigned(byte[] raw)
    {
        var len = BinaryPrimitives.ReadUInt32BigEndian(raw);
        var body = raw[4..(4 + (int)len)];
        var sig = raw[(4 + (int)len)..(4 + (int)len + 64)];
        if (4 + len + 64 != raw.Length) throw new InvalidOperationException("envelope length");
        return (body, sig);
    }
}

/// <summary>Replay rules shared with <c>applyMembershipOp</c> in the TypeScript module.</summary>
public static class GroupMembershipChain
{
    public sealed record Member(Guid UserId, GroupMembershipCodec.Role Role, byte[] Mik, bool Active, string? ServerDomain = null);
    public sealed record State(int Epoch, byte[] LastHash, List<Member> Members);

    public static State Empty() => new(0, new byte[32], []);

    public static State Apply(State state, GroupMembershipCodec.Body op, byte[] body)
    {
        if (op.Epoch != state.Epoch + 1) throw new InvalidOperationException("epoch");
        if (!op.PrevHash.AsSpan().SequenceEqual(state.LastHash)) throw new InvalidOperationException("prevHash");
        var members = state.Members.Select(m => new Member(m.UserId, m.Role, m.Mik.ToArray(), m.Active, m.ServerDomain)).ToList();
        if (op.Op == GroupMembershipCodec.Op.Genesis)
        {
            if (state.Epoch != 0) throw new InvalidOperationException("genesis");
            var pins = op.Members ?? throw new InvalidOperationException("members");
            if (!pins.Any(m => m.Role == GroupMembershipCodec.Role.Admin && m.UserId == op.SignerUserId))
                throw new InvalidOperationException("signer");
            return new State(1, GroupMembershipCodec.Hash(body), pins.Select(m => new Member(m.UserId, m.Role, m.Mik.ToArray(), true, m.ServerDomain)).ToList());
        }
        Member? Active(Guid id) => members.FirstOrDefault(m => m.UserId == id && m.Active);
        void RequireAdmin()
        {
            var m = Active(op.SignerUserId);
            if (m is null || m.Role != GroupMembershipCodec.Role.Admin) throw new InvalidOperationException("not admin");
        }
        switch (op.Op)
        {
            case GroupMembershipCodec.Op.Add:
            case GroupMembershipCodec.Op.Rejoin:
                RequireAdmin();
                var subject = op.SubjectUserId ?? throw new InvalidOperationException("subject");
                var existing = members.FirstOrDefault(m => m.UserId == subject);
                if (existing is { Active: true }) throw new InvalidOperationException("exists");
                if (existing is null && op.Op == GroupMembershipCodec.Op.Rejoin) throw new InvalidOperationException("rejoin");
                if (existing is not null)
                {
                    var i = members.FindIndex(m => m.UserId == subject);
                    members[i] = new Member(subject, GroupMembershipCodec.Role.Member, op.SubjectMik!.ToArray(), true, op.SubjectServerDomain ?? existing.ServerDomain);
                }
                else
                {
                    members.Add(new Member(subject, GroupMembershipCodec.Role.Member, op.SubjectMik!.ToArray(), true, op.SubjectServerDomain));
                }
                break;
            case GroupMembershipCodec.Op.Remove:
                RequireAdmin();
                var rid = op.SubjectUserId ?? throw new InvalidOperationException("subject");
                if (rid == op.SignerUserId || Active(rid) is null) throw new InvalidOperationException("remove");
                var ri = members.FindIndex(m => m.UserId == rid);
                members[ri] = members[ri] with { Active = false };
                break;
            case GroupMembershipCodec.Op.Leave:
                if (op.SubjectUserId != op.SignerUserId) throw new InvalidOperationException("leave");
                var me = Active(op.SignerUserId) ?? throw new InvalidOperationException("not member");
                var admins = members.Where(m => m.Active && m.Role == GroupMembershipCodec.Role.Admin).ToList();
                var others = members.Count(m => m.Active && m.UserId != me.UserId);
                if (me.Role == GroupMembershipCodec.Role.Admin && admins.Count == 1 && others > 0)
                {
                    if (op.SuccessorUserId is not { } sid || sid == me.UserId || Active(sid) is null)
                        throw new InvalidOperationException("successor");
                    var si = members.FindIndex(m => m.UserId == sid);
                    members[si] = members[si] with { Role = GroupMembershipCodec.Role.Admin };
                }
                else if (op.SuccessorUserId is not null)
                {
                    throw new InvalidOperationException("successor");
                }
                var mi = members.FindIndex(m => m.UserId == me.UserId);
                members[mi] = members[mi] with { Active = false };
                break;
        }
        return new State(op.Epoch, GroupMembershipCodec.Hash(body), members);
    }
}
