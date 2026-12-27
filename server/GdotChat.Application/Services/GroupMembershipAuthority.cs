using GdotChat.Application.Identity;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace GdotChat.Application.Services;

/// <summary>
/// Checks a signed membership statement against the signer's device list and the hash chain,
/// then returns the chain state the group rows should match. The server stores the statement;
/// it cannot invent one.
/// </summary>
public sealed class GroupMembershipAuthority
{
    private readonly DbContext _db;
    private readonly Identity.IdentityClock _clock;

    public GroupMembershipAuthority(DbContext db, Identity.IdentityClock clock)
    {
        _db = db;
        _clock = clock;
    }

    public const int DefaultOpsPageSize = 200;
    public const int MaxOpsPageSize = 200;

    public sealed record OpsPage(
        IReadOnlyList<GroupMembershipOpRecord> Items,
        bool HasMore,
        int? NextAfterEpoch);

    public static int ClampOpsLimit(int? limit) =>
        Math.Clamp(limit ?? DefaultOpsPageSize, 1, MaxOpsPageSize);

    public readonly record struct Verified(byte[] Body, byte[] Signature, GroupMembershipCodec.Body Op, GroupMembershipChain.State State);

    public async Task<Verified> VerifyNextAsync(Guid groupId, string signedBase64, CancellationToken ct)
    {
        var (body, sig) = DecodeEnvelope(signedBase64);
        var op = GroupMembershipCodec.Decode(body);
        if (op.GroupId != groupId) throw new InvalidMessageRequestException("Membership statement is for a different group");
        await VerifySignatureAndMikAsync(op, body, sig, ct);
        var state = await ReplayAsync(groupId, ct);
        GroupMembershipChain.State next;
        try { next = GroupMembershipChain.Apply(state, op, body); }
        catch (InvalidOperationException e) { throw new InvalidMessageRequestException(e.Message); }
        return new Verified(body, sig, op, next);
    }

    /// <summary>Genesis for a group id that does not exist yet. The id is the one inside the statement.</summary>
    public async Task<Verified> VerifyGenesisAsync(string signedBase64, CancellationToken ct)
    {
        var (body, sig) = DecodeEnvelope(signedBase64);
        var op = GroupMembershipCodec.Decode(body);
        if (op.Op != GroupMembershipCodec.Op.Genesis || op.Epoch != 1)
            throw new InvalidMessageRequestException("Creating a group requires a genesis statement");
        await VerifySignatureAndMikAsync(op, body, sig, ct);
        GroupMembershipChain.State next;
        try { next = GroupMembershipChain.Apply(GroupMembershipChain.Empty(), op, body); }
        catch (InvalidOperationException e) { throw new InvalidMessageRequestException(e.Message); }
        return new Verified(body, sig, op, next);
    }

    public async Task PersistAsync(Guid groupId, Verified v, DateTimeOffset now, CancellationToken ct)
    {
        _db.Set<GroupMembershipOpRecord>().Add(new GroupMembershipOpRecord
        {
            Id = Guid.NewGuid(),
            GroupId = groupId,
            Epoch = v.Op.Epoch,
            Body = v.Body,
            Signature = v.Signature,
            SignerUserId = v.Op.SignerUserId,
            SignerDeviceId = v.Op.SignerDeviceId,
            CreatedAt = now,
        });
        await SyncMembersAsync(groupId, v.State, now, ct);
    }

    public async Task<OpsPage> ListPageAsync(
        Guid groupId,
        int afterEpoch,
        int? limit = null,
        int? maxEpoch = null,
        CancellationToken ct = default)
    {
        var safeAfter = Math.Max(0, afterEpoch);
        var pageSize = ClampOpsLimit(limit);
        var query = _db.Set<GroupMembershipOpRecord>()
            .AsNoTracking()
            .Where(o => o.GroupId == groupId && o.Epoch > safeAfter);
        if (maxEpoch is int max)
            query = query.Where(o => o.Epoch <= max);

        var rows = await query
            .OrderBy(o => o.Epoch)
            .Take(pageSize + 1)
            .ToListAsync(ct);

        var hasMore = rows.Count > pageSize;
        if (hasMore)
            rows.RemoveAt(rows.Count - 1);

        int? nextAfterEpoch = hasMore && rows.Count > 0 ? rows[^1].Epoch : null;
        return new OpsPage(rows, hasMore, nextAfterEpoch);
    }

    public async Task<IReadOnlyList<GroupMembershipOpRecord>> ListAsync(Guid groupId, int afterEpoch, CancellationToken ct) =>
        (await ListPageAsync(groupId, afterEpoch, DefaultOpsPageSize, null, ct)).Items;

    private async Task<GroupMembershipChain.State> ReplayAsync(Guid groupId, CancellationToken ct)
    {
        var state = GroupMembershipChain.Empty();
        var afterEpoch = 0;
        while (true)
        {
            var batch = await _db.Set<GroupMembershipOpRecord>()
                .AsNoTracking()
                .Where(o => o.GroupId == groupId && o.Epoch > afterEpoch)
                .OrderBy(o => o.Epoch)
                .Take(MaxOpsPageSize)
                .ToListAsync(ct);
            if (batch.Count == 0)
                break;
            foreach (var row in batch)
            {
                var op = GroupMembershipCodec.Decode(row.Body);
                state = GroupMembershipChain.Apply(state, op, row.Body);
                afterEpoch = row.Epoch;
            }
            if (batch.Count < MaxOpsPageSize)
                break;
        }
        return state;
    }

    private async Task VerifySignatureAndMikAsync(GroupMembershipCodec.Body op, byte[] body, byte[] sig, CancellationToken ct)
    {
        var listRow = await _db.Set<StoredDeviceList>()
            .AsNoTracking()
            .FirstOrDefaultAsync(x => x.UserId == op.SignerUserId && x.Version == op.SignerListVersion, ct)
            ?? throw new InvalidMessageRequestException("Signer device list was not found");
        var list = DeviceListCodec.Decode(listRow.Body);
        var device = list.Devices.FirstOrDefault(d => d.DeviceId == op.SignerDeviceId)
            ?? throw new GroupForbiddenException("Signer device is not in that device list");
        var nowMs = _clock.UtcNow.ToUnixTimeMilliseconds();
        if (!DeviceListSignatures.IsActiveAt(device, nowMs))
            throw new GroupForbiddenException("Signer device is not active");
        if (!DeviceListSignatures.VerifyP256(device.DskPublic, GroupMembershipCodec.SigMessage(body), sig))
            throw new InvalidMessageRequestException("Membership signature is not valid");

        // A statement naming an old list version must not let a device that was removed (or
        // re-keyed) since then keep signing: it has to still be active in the newest list too.
        var latestRow = await _db.Set<StoredDeviceList>()
            .AsNoTracking()
            .Where(x => x.UserId == op.SignerUserId)
            .OrderByDescending(x => x.Version)
            .FirstAsync(ct);
        if (latestRow.Version != listRow.Version)
        {
            var latest = DeviceListCodec.Decode(latestRow.Body);
            var current = latest.Devices.FirstOrDefault(d => d.DeviceId == op.SignerDeviceId);
            if (current is null || !DeviceListSignatures.IsActiveAt(current, nowMs)
                || !current.DskPublic.AsSpan().SequenceEqual(device.DskPublic))
                throw new GroupForbiddenException("Signer device is no longer on its account's current device list");
        }

        if (op.Op == GroupMembershipCodec.Op.Genesis)
        {
            // PERF-13: one batched query for every member's newest device list instead of one
            // round-trip per member (up to 256 sequential queries per group creation).
            await RequireMiksAsync(op.Members!, ct);
        }
        else if (op.SubjectMik is not null && op.SubjectUserId is { } sid)
        {
            await RequireMikAsync(sid, op.SubjectMik, ct);
        }
    }

    private async Task RequireMikAsync(Guid userId, byte[] mik, CancellationToken ct)
    {
        var row = await _db.Set<StoredDeviceList>().AsNoTracking()
            .Where(x => x.UserId == userId)
            .OrderByDescending(x => x.Version)
            .FirstOrDefaultAsync(ct)
            ?? throw new InvalidMessageRequestException("Subject has no device list");
        var current = DeviceListCodec.Decode(row.Body).MikPublic;
        if (!current.AsSpan().SequenceEqual(mik))
            throw new InvalidMessageRequestException("Subject identity key does not match the signed statement");
    }

    /// <summary>
    /// Batched form of <see cref="RequireMikAsync"/> for genesis statements: loads the newest
    /// <see cref="StoredDeviceList"/> of every distinct member in a single SQL query, then applies
    /// exactly the same per-member checks, in the same member order, as the sequential version.
    /// </summary>
    private async Task RequireMiksAsync(IReadOnlyList<GroupMembershipCodec.MemberPin> members, CancellationToken ct)
    {
        if (members.Count == 0) return;
        var userIds = members.Select(m => m.UserId).Distinct().ToList();
        var lists = _db.Set<StoredDeviceList>();
        // "Latest per user" = the row whose Version equals MAX(Version) for that user. Translates to
        // one SELECT ... WHERE "UserId" IN (...) AND "Version" = (SELECT MAX(...) ...) statement.
        var latestRows = await lists.AsNoTracking()
            .Where(x => userIds.Contains(x.UserId)
                && x.Version == lists.Where(y => y.UserId == x.UserId).Max(y => y.Version))
            .Take(userIds.Count)
            .ToListAsync(ct);
        var latestByUser = new Dictionary<Guid, StoredDeviceList>(latestRows.Count);
        foreach (var row in latestRows)
            latestByUser[row.UserId] = row;

        foreach (var m in members)
        {
            if (!latestByUser.TryGetValue(m.UserId, out var row))
                throw new InvalidMessageRequestException("Subject has no device list");
            var current = DeviceListCodec.Decode(row.Body).MikPublic;
            if (!current.AsSpan().SequenceEqual(m.Mik))
                throw new InvalidMessageRequestException("Subject identity key does not match the signed statement");
        }
    }

    private async Task SyncMembersAsync(Guid groupId, GroupMembershipChain.State state, DateTimeOffset now, CancellationToken ct)
    {
        var rows = await _db.Set<GroupMember>().Where(m => m.GroupId == groupId).ToListAsync(ct);
        // PERF-13: O(1) lookups instead of a linear scan of state.Members / rows per iteration.
        var stateByUser = new Dictionary<Guid, GroupMembershipChain.Member>(state.Members.Count);
        foreach (var sm in state.Members)
            stateByUser.TryAdd(sm.UserId, sm); // First(...) semantics: keep the first occurrence
        var known = state.Members.Select(m => m.UserId).ToHashSet();
        // PERF-39: Pick one canonical row per user (active first, then latest) so rejoin never reactivates two rows.
        var canonicalByUser = rows
            .GroupBy(r => r.UserId)
            .ToDictionary(
                g => g.Key,
                g => g.OrderByDescending(r => r.LeftAt == null)
                    .ThenByDescending(r => r.JoinedAt)
                    .ThenByDescending(r => r.Id)
                    .First());
        var rowUserIds = canonicalByUser.Keys.ToHashSet();
        foreach (var row in rows)
        {
            if (!known.Contains(row.UserId))
            {
                if (row.LeftAt is null) row.LeftAt = now;
                continue;
            }
            var m = stateByUser[row.UserId];
            var role = m.Role == GroupMembershipCodec.Role.Admin ? GroupMemberRole.Admin : GroupMemberRole.Member;
            row.Role = role;
            if (!ReferenceEquals(row, canonicalByUser[row.UserId]))
            {
                if (row.LeftAt is null) row.LeftAt = now;
                continue;
            }
            if (m.Active) row.LeftAt = null;
            else if (row.LeftAt is null) row.LeftAt = now;
        }
        foreach (var m in state.Members)
        {
            if (rowUserIds.Contains(m.UserId)) continue;
            var role = m.Role == GroupMembershipCodec.Role.Admin ? GroupMemberRole.Admin : GroupMemberRole.Member;
            _db.Set<GroupMember>().Add(new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = m.UserId,
                Role = role,
                JoinedAt = now,
                LeftAt = m.Active ? null : now,
            });
        }
    }

    private static (byte[] Body, byte[] Signature) DecodeEnvelope(string signedBase64)
    {
        byte[] raw;
        try { raw = Convert.FromBase64String(signedBase64); }
        catch (FormatException) { throw new InvalidMessageRequestException("Signed membership is not valid Base64"); }
        try { return GroupMembershipCodec.DecodeSigned(raw); }
        catch (Exception e) when (e is InvalidOperationException or ArgumentException or IndexOutOfRangeException)
        {
            throw new InvalidMessageRequestException("Signed membership could not be read");
        }
    }
}
