using GdotChat.Application.Validation;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Mapping;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

public class GroupService : IGroupService
{
    private readonly GdotChat.Application.Identity.IdentityClock _identityClock;
    private readonly GroupMembershipHideHook? _hideHook;
    public const int DefaultMaxMembers = 256;
    public const int DefaultListPageSize = 50;
    public const int MaxListPageSize = 100;

    private readonly DbContext _db;
    private readonly IMessageNotifier _notifier;
    private readonly IEnvelopeNotifyQueue _notifyQueue;
    private readonly RelayOptions _relayOptions;
    private readonly GroupOptions _groupOptions;
    private readonly IOptionsMonitor<FederationOptions>? _federationOptions;
    private readonly IGroupDeliveryAccessPropagator? _deliveryAccessPropagator;
    private readonly ILogger<GroupService> _logger;

    public GroupService(
        DbContext db,
        IMessageNotifier notifier,
        IEnvelopeNotifyQueue notifyQueue,
        IOptions<RelayOptions> relayOptions,
        IOptions<GroupOptions> groupOptions,
        ILogger<GroupService> logger,
        GdotChat.Application.Identity.IdentityClock? identityClock = null,
        GroupMembershipHideHook? hideHook = null,
        IOptionsMonitor<FederationOptions>? federationOptions = null,
        IGroupDeliveryAccessPropagator? deliveryAccessPropagator = null)
    {
        _identityClock = identityClock ?? GdotChat.Application.Identity.IdentityClock.System;
        _hideHook = hideHook;
        _db = db;
        _notifier = notifier;
        _notifyQueue = notifyQueue;
        _relayOptions = relayOptions.Value;
        _groupOptions = groupOptions.Value;
        _federationOptions = federationOptions;
        _deliveryAccessPropagator = deliveryAccessPropagator;
        _logger = logger;
    }

    private int MaxMembers =>
        _groupOptions.MaxMembers > 0 ? _groupOptions.MaxMembers : DefaultMaxMembers;

    private string? OwnDomain =>
        _federationOptions is not null
        && FederationDomain.TryNormalize(_federationOptions.CurrentValue.ServerDomain, out var d)
            ? d
            : null;

    private static string? ResolveHomeServerDomain(IEnumerable<FederatedGroupRoute> routes, string? ownDomain)
    {
        string? firstValid = null;
        foreach (var route in routes)
        {
            if (!FederationDomain.TryNormalize(route.HomeServerDomain, out var home))
                continue;
            firstValid ??= home;
            if (ownDomain is null || !string.Equals(home, ownDomain, StringComparison.Ordinal))
                return home;
        }
        return ownDomain is not null && string.Equals(firstValid, ownDomain, StringComparison.Ordinal)
            ? null
            : firstValid;
    }

    private static bool IsRemoteDomain(string? rawDomain, string? ownDomain, out string normalized)
    {
        if (!FederationDomain.TryNormalize(rawDomain, out normalized))
            return false;
        return ownDomain is null || !string.Equals(normalized, ownDomain, StringComparison.Ordinal);
    }

    private static Dictionary<Guid, (FederatedGroupRoute Route, string Domain)> DedupeRemoteRoutes(
        IEnumerable<FederatedGroupRoute> routes,
        string? ownDomain)
    {
        var map = new Dictionary<Guid, (FederatedGroupRoute Route, string Domain)>();
        foreach (var r in routes)
        {
            if (!IsRemoteDomain(r.RemoteServerDomain, ownDomain, out var remoteDomain))
                continue;
            if (!map.TryGetValue(r.RemoteUserId, out var existing))
            {
                map[r.RemoteUserId] = (r, remoteDomain);
                continue;
            }
            var existingActive = existing.Route.LeftAt == null;
            var candidateActive = r.LeftAt == null;
            if ((candidateActive && !existingActive)
                || (candidateActive == existingActive && r.JoinedAt > existing.Route.JoinedAt))
            {
                map[r.RemoteUserId] = (r, remoteDomain);
            }
        }
        return map;
    }

    public async Task<GroupSummaryDto> CreateAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        CreateGroupRequest request,
        CancellationToken ct = default)
    {
        var memberIds = (request.MemberUserIds ?? Array.Empty<Guid>())
            .Where(id => id != callerUserId)
            .Distinct()
            .ToList();

        // Creator + members
        if (memberIds.Count + 1 > MaxMembers)
            throw new GroupFullException();

        if (string.IsNullOrWhiteSpace(request.SignedMembershipBase64))
            throw new InvalidMessageRequestException("Signed membership is required");

        if (memberIds.Count > 0)
        {
            var existingUserCount = await _db.Set<User>()
                .AsNoTracking()
                .CountAsync(u => memberIds.Contains(u.Id) && !u.IsDeleted, ct);
            if (existingUserCount != memberIds.Count)
                throw new UserNotFoundException();
        }

        var authority = new GroupMembershipAuthority(_db, _identityClock);
        var verified = await authority.VerifyGenesisAsync(request.SignedMembershipBase64, ct);
        if (verified.Op.SignerUserId != callerUserId || verified.Op.SignerDeviceId != callerDeviceId)
            throw new GroupForbiddenException("Genesis must be signed by this device");
        var claimed = memberIds.Append(callerUserId).ToHashSet();
        var signedIds = verified.State.Members.Select(m => m.UserId).ToHashSet();
        if (!claimed.SetEquals(signedIds))
            throw new InvalidMessageRequestException("Member list does not match the signed genesis");
        if (await _db.Set<ChatGroup>().AnyAsync(g => g.Id == verified.Op.GroupId, ct))
            throw new InvalidMessageRequestException("Group id already exists");

        // SEC-71: group titles travel exclusively inside E2EE group_metadata control messages.
        GroupMetadataGuard.EnsureEmpty(request.EncryptedMetadataBase64);

        var now = DateTimeOffset.UtcNow;
        var group = new ChatGroup
        {
            Id = verified.Op.GroupId,
            EncryptedMetadata = null,
            CreatedByUserId = callerUserId,
            CreatedAt = now,
            LastActivityAt = now,
        };
        _db.Set<ChatGroup>().Add(group);
        // One SaveChanges → the group, its genesis statement and its members commit together.
        await authority.PersistAsync(group.Id, verified, now, ct);
        await SaveGroupAuthorityChangesAsync(ct);

        await NotifyMembershipAsync(
            group.Id,
            "created",
            callerUserId,
            subjectUserId: null,
            now,
            ct);

        return await ToSummaryAsync(group.Id, callerUserId, ct);
    }

    public async Task<GroupListPageDto> ListMyGroupsAsync(
        Guid callerUserId,
        int? limit = null,
        string? afterCursor = null,
        CancellationToken ct = default)
    {
        var pageSize = Math.Clamp(limit ?? DefaultListPageSize, 1, MaxListPageSize);

        DateTimeOffset? cursorAt = null;
        Guid? cursorId = null;
        if (!string.IsNullOrWhiteSpace(afterCursor))
        {
            if (!GroupListCursor.TryDecode(afterCursor, out var at, out var id))
                throw new InvalidMessageRequestException("Invalid after cursor");
            cursorAt = at;
            cursorId = id;
        }

        // Single projection query (AsNoTracking). Ordered by LastActivityAt DESC, Id DESC.
        var members = _db.Set<GroupMember>().AsNoTracking();
        var groups = _db.Set<ChatGroup>().AsNoTracking();

        var q =
            from m in members
            where m.UserId == callerUserId && m.LeftAt == null
            join g in groups on m.GroupId equals g.Id
            select new { Group = g, MyRole = m.Role };

        if (cursorAt is DateTimeOffset cAt && cursorId is Guid cId)
        {
            q = q.Where(x =>
                x.Group.LastActivityAt < cAt
                || (x.Group.LastActivityAt == cAt && x.Group.Id.CompareTo(cId) < 0));
        }

        var fedRoutes = _db.Set<FederatedGroupRoute>().AsNoTracking();
        var rows = await q
            .OrderByDescending(x => x.Group.LastActivityAt)
            .ThenByDescending(x => x.Group.Id)
            .Take(pageSize + 1)
            .Select(x => new
            {
                x.Group.Id,
                x.Group.EncryptedMetadata,
                x.Group.CreatedByUserId,
                x.Group.CreatedAt,
                x.Group.LastActivityAt,
                x.MyRole,
                MemberCount = members.Count(mm => mm.GroupId == x.Group.Id && mm.LeftAt == null),
                HasFedRoutes = fedRoutes.Any(rt => rt.GroupId == x.Group.Id),
            })
            .ToListAsync(ct);

        string? next = null;
        if (rows.Count > pageSize)
        {
            rows = rows.Take(pageSize).ToList();
            var last = rows[^1];
            next = GroupListCursor.Encode(last.LastActivityAt, last.Id);
        }

        var ownDomain = OwnDomain;
        var pageGroupIds = rows.Where(r => r.HasFedRoutes).Select(r => r.Id).ToList();
        var routesByGroup = new Dictionary<Guid, List<FederatedGroupRoute>>();
        var localActiveByGroup = new Dictionary<Guid, HashSet<Guid>>();
        if (pageGroupIds.Count > 0)
        {
            var routeRows = await _db.Set<FederatedGroupRoute>()
                .AsNoTracking()
                .Where(rt => pageGroupIds.Contains(rt.GroupId))
                .ToListAsync(ct);
            foreach (var rt in routeRows)
            {
                if (!routesByGroup.TryGetValue(rt.GroupId, out var list))
                {
                    list = new List<FederatedGroupRoute>();
                    routesByGroup[rt.GroupId] = list;
                }
                list.Add(rt);
            }
            if (routesByGroup.Count > 0)
            {
                var fedIds = routesByGroup.Keys.ToList();
                var activeLocal = await _db.Set<GroupMember>()
                    .AsNoTracking()
                    .Where(m => fedIds.Contains(m.GroupId) && m.LeftAt == null)
                    .Select(m => new { m.GroupId, m.UserId })
                    .ToListAsync(ct);
                foreach (var al in activeLocal)
                {
                    if (!localActiveByGroup.TryGetValue(al.GroupId, out var set))
                    {
                        set = new HashSet<Guid>();
                        localActiveByGroup[al.GroupId] = set;
                    }
                    set.Add(al.UserId);
                }
            }
        }

        var items = rows.Select(r =>
        {
            string? homeServerDomain = null;
            var memberCount = r.MemberCount;
            if (routesByGroup.TryGetValue(r.Id, out var groupRoutes))
            {
                homeServerDomain = ResolveHomeServerDomain(groupRoutes, ownDomain);
                var remoteMap = DedupeRemoteRoutes(groupRoutes, ownDomain);
                localActiveByGroup.TryGetValue(r.Id, out var localSet);
                memberCount += remoteMap.Count(kv =>
                    kv.Value.Route.LeftAt == null && (localSet is null || !localSet.Contains(kv.Key)));
            }
            return new GroupSummaryDto(
                r.Id,
                r.EncryptedMetadata is null ? null : Convert.ToBase64String(r.EncryptedMetadata),
                r.CreatedByUserId,
                r.CreatedAt,
                r.LastActivityAt,
                memberCount,
                r.MyRole.ToString().ToLowerInvariant(),
                homeServerDomain);
        }).ToList();

        return new GroupListPageDto(items, next);
    }

    public async Task<IReadOnlyList<GroupMemberDto>> ListMembersAsync(
        Guid callerUserId,
        Guid groupId,
        CancellationToken ct = default)
    {
        await EnsureCurrentMemberAsync(groupId, callerUserId, ct);

        var rows = await _db.Set<GroupMember>()
            .AsNoTracking()
            .Where(m => m.GroupId == groupId)
            .Join(
                _db.Set<User>().AsNoTracking(),
                m => m.UserId,
                u => u.Id,
                (m, u) => new { m.UserId, u.Username, m.Role, m.JoinedAt, m.LeftAt })
            .OrderBy(x => x.LeftAt != null)
            .ThenBy(x => x.JoinedAt)
            .Take(MaxMembers)
            .ToListAsync(ct);

        var ownDomain = OwnDomain;
        var routes = await _db.Set<FederatedGroupRoute>()
            .AsNoTracking()
            .Where(rt => rt.GroupId == groupId)
            .ToListAsync(ct);
        var remoteByUser = routes.Count == 0
            ? new Dictionary<Guid, (FederatedGroupRoute Route, string Domain)>()
            : DedupeRemoteRoutes(routes, ownDomain);

        var localIds = new HashSet<Guid>();
        var result = new List<GroupMemberDto>(rows.Count + remoteByUser.Count);
        foreach (var x in rows)
        {
            localIds.Add(x.UserId);
            string? serverDomain = remoteByUser.TryGetValue(x.UserId, out var rem) ? rem.Domain : null;
            result.Add(new GroupMemberDto(
                x.UserId,
                x.Username,
                x.Role.ToString().ToLowerInvariant(),
                x.JoinedAt,
                x.LeftAt,
                serverDomain));
        }

        foreach (var kv in remoteByUser)
        {
            if (localIds.Contains(kv.Key))
                continue;
            var route = kv.Value.Route;
            var remoteDomain = kv.Value.Domain;
            var shortId = kv.Key.ToString("N")[..8];
            result.Add(new GroupMemberDto(
                kv.Key,
                $"{shortId}@{remoteDomain}",
                string.Equals(route.Role, "admin", StringComparison.OrdinalIgnoreCase) ? "admin" : "member",
                route.JoinedAt,
                route.LeftAt,
                remoteDomain));
        }

        return result
            .OrderBy(m => m.LeftAt != null)
            .ThenBy(m => m.JoinedAt)
            .Take(MaxMembers)
            .ToList();
    }

    [AllowSaveChangesInLoop("Chained-epoch transaction: authority.VerifyNextAsync reads the prior epoch saved inside tx.")]
    public async Task AddMembersAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        Guid groupId,
        AddGroupMembersRequest request,
        CancellationToken ct = default)
    {
        var me = await EnsureCurrentMemberAsync(groupId, callerUserId, ct);
        if (me.Role != GroupMemberRole.Admin)
            throw new GroupForbiddenException("Only admins can add members");

        var ids = (request.UserIds ?? Array.Empty<Guid>()).ToList();
        if (ids.Count == 0)
            throw new InvalidMessageRequestException("UserIds required");

        var sigs = request.SignedMembershipBase64 ?? Array.Empty<string>();
        if (sigs.Count != ids.Count)
            throw new InvalidMessageRequestException("Each added member needs a signed statement");

        var distinctIds = ids.Distinct().ToList();
        var existingUserCount = await _db.Set<User>()
            .AsNoTracking()
            .CountAsync(u => distinctIds.Contains(u.Id) && !u.IsDeleted, ct);
        if (existingUserCount != distinctIds.Count)
            throw new UserNotFoundException();

        var currentCount = await _db.Set<GroupMember>()
            .CountAsync(m => m.GroupId == groupId && m.LeftAt == null, ct);

        var authority = new GroupMembershipAuthority(_db, _identityClock);
        var now = DateTimeOffset.UtcNow;
        // A multi-add is one chained batch: all statements apply, or none do.
        await using var tx = await _db.Database.BeginTransactionAsync(ct);
        var existingMemberRows = await _db.Set<GroupMember>()
            .AsNoTracking()
            .Where(m => m.GroupId == groupId && distinctIds.Contains(m.UserId))
            .Select(m => new { m.UserId, m.LeftAt })
            .ToListAsync(ct);
        var activeMemberIds = existingMemberRows
            .Where(m => m.LeftAt == null)
            .Select(m => m.UserId)
            .ToHashSet();
        var everMemberIds = existingMemberRows
            .Select(m => m.UserId)
            .ToHashSet();

        var added = new List<Guid>();
        for (var i = 0; i < ids.Count; i++)
        {
            var uid = ids[i];
            if (activeMemberIds.Contains(uid))
                continue;

            if (currentCount + 1 > MaxMembers)
                throw new GroupFullException();

            var verified = await authority.VerifyNextAsync(groupId, sigs[i], ct);
            var expect = everMemberIds.Contains(uid)
                ? GroupMembershipCodec.Op.Rejoin
                : GroupMembershipCodec.Op.Add;
            if (verified.Op.Op != expect && verified.Op.Op != GroupMembershipCodec.Op.Add && verified.Op.Op != GroupMembershipCodec.Op.Rejoin)
                throw new InvalidMessageRequestException("Signed statement is not an add");
            if (verified.Op.SubjectUserId != uid)
                throw new InvalidMessageRequestException("Signed statement names a different member");
            if (verified.Op.SignerUserId != callerUserId || verified.Op.SignerDeviceId != callerDeviceId)
                throw new GroupForbiddenException("Add must be signed by this device");
            if (verified.Op.Op != GroupMembershipCodec.Op.Add && verified.Op.Op != GroupMembershipCodec.Op.Rejoin)
                throw new InvalidMessageRequestException("Signed statement is not an add");

            await authority.PersistAsync(groupId, verified, now, ct);
            await SaveGroupAuthorityChangesAsync(ct);
            activeMemberIds.Add(uid);
            everMemberIds.Add(uid);
            currentCount += 1;
            added.Add(uid);
        }
        await tx.CommitAsync(ct);
        foreach (var uid in added)
            await NotifyMembershipAsync(groupId, "added", callerUserId, uid, now, ct);
    }

    public async Task RemoveMemberAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        Guid groupId,
        Guid subjectUserId,
        string? signedMembershipBase64,
        CancellationToken ct = default)
    {
        var me = await EnsureCurrentMemberAsync(groupId, callerUserId, ct);
        if (me.Role != GroupMemberRole.Admin)
            throw new GroupForbiddenException("Only admins can remove members");
        if (subjectUserId == callerUserId)
            throw new GroupForbiddenException("Use leave to remove yourself");
        if (!await _db.Set<GroupMember>()
                .AsNoTracking()
                .AnyAsync(m => m.GroupId == groupId && m.UserId == subjectUserId && m.LeftAt == null, ct))
            throw new NotGroupMemberException();
        if (string.IsNullOrWhiteSpace(signedMembershipBase64))
            throw new InvalidMessageRequestException("Signed membership is required");

        var authority = new GroupMembershipAuthority(_db, _identityClock);
        var verified = await authority.VerifyNextAsync(groupId, signedMembershipBase64, ct);
        if (verified.Op.Op != GroupMembershipCodec.Op.Remove || verified.Op.SubjectUserId != subjectUserId)
            throw new InvalidMessageRequestException("Signed statement is not this removal");
        if (verified.Op.SignerUserId != callerUserId || verified.Op.SignerDeviceId != callerDeviceId)
            throw new GroupForbiddenException("Removal must be signed by this device");

        var now = DateTimeOffset.UtcNow;
        await authority.PersistAsync(groupId, verified, now, ct);
        // SEC-89: clear group DeliveryAccessKeyHash immediately on removal so the old key is rejected until rotated.
        var rmGroup = await _db.Set<ChatGroup>().FirstOrDefaultAsync(g => g.Id == groupId, ct);
        if (rmGroup is not null)
            rmGroup.DeliveryAccessKeyHash = null;
        await SaveGroupAuthorityChangesAsync(ct);
        if (_deliveryAccessPropagator is not null)
        {
            try { await _deliveryAccessPropagator.PropagateAsync(groupId, null, ct); }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "SEC-89: best-effort peer clear of DeliveryAccessKeyHash failed for group {GroupId}", groupId);
            }
        }
        await NotifyMembershipAsync(groupId, "removed", callerUserId, subjectUserId, now, ct);
    }

    public async Task LeaveAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        Guid groupId,
        string? signedMembershipBase64,
        CancellationToken ct = default)
    {
        _ = await EnsureCurrentMemberAsync(groupId, callerUserId, ct);
        if (string.IsNullOrWhiteSpace(signedMembershipBase64))
            throw new InvalidMessageRequestException("Signed membership is required");
        var authority = new GroupMembershipAuthority(_db, _identityClock);
        var verified = await authority.VerifyNextAsync(groupId, signedMembershipBase64, ct);
        if (verified.Op.Op != GroupMembershipCodec.Op.Leave || verified.Op.SubjectUserId != callerUserId)
            throw new InvalidMessageRequestException("Signed statement is not this leave");
        if (verified.Op.SignerUserId != callerUserId || verified.Op.SignerDeviceId != callerDeviceId)
            throw new GroupForbiddenException("Leave must be signed by this device");

        var now = DateTimeOffset.UtcNow;
        await authority.PersistAsync(groupId, verified, now, ct);
        // SEC-89: clear group DeliveryAccessKeyHash immediately on leave so the old key is rejected until rotated.
        var lvGroup = await _db.Set<ChatGroup>().FirstOrDefaultAsync(g => g.Id == groupId, ct);
        if (lvGroup is not null)
            lvGroup.DeliveryAccessKeyHash = null;
        await SaveGroupAuthorityChangesAsync(ct);
        if (_deliveryAccessPropagator is not null)
        {
            try { await _deliveryAccessPropagator.PropagateAsync(groupId, null, ct); }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "SEC-89: best-effort peer clear of DeliveryAccessKeyHash failed for group {GroupId}", groupId);
            }
        }
        await NotifyMembershipAsync(groupId, "left", callerUserId, callerUserId, now, ct);
    }

    public async Task<IReadOnlyList<GroupMembershipOpDto>> ListOpsAsync(
        Guid callerUserId,
        Guid groupId,
        int afterEpoch,
        CancellationToken ct = default) =>
        (await ListOpsPageAsync(callerUserId, groupId, afterEpoch, GroupMembershipAuthority.DefaultOpsPageSize, ct)).Items;

    public async Task<GroupMembershipOpsPageDto> ListOpsPageAsync(
        Guid callerUserId,
        Guid groupId,
        int afterEpoch,
        int? limit = null,
        CancellationToken ct = default)
    {
        await EnsureCurrentMemberAsync(groupId, callerUserId, ct);
        var maxEpoch = _hideHook?.MaxEpochFor(groupId, callerUserId);
        var page = await new GroupMembershipAuthority(_db, _identityClock)
            .ListPageAsync(groupId, afterEpoch, limit, maxEpoch, ct);
        var items = page.Items.Select(o => new GroupMembershipOpDto(
            o.Epoch,
            Convert.ToBase64String(o.Body),
            Convert.ToBase64String(o.Signature),
            o.SignerUserId,
            o.SignerDeviceId)).ToList();
        return new GroupMembershipOpsPageDto(items, page.HasMore, page.NextAfterEpoch);
    }

    public async Task ConfirmLegacyAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        Guid groupId,
        string signedMembershipBase64,
        CancellationToken ct = default)
    {
        var me = await EnsureCurrentMemberAsync(groupId, callerUserId, ct);
        if (me.Role != GroupMemberRole.Admin)
            throw new GroupForbiddenException("Only admins can confirm membership");
        if (await _db.Set<GroupMembershipOpRecord>().AnyAsync(o => o.GroupId == groupId, ct))
            throw new InvalidMessageRequestException("This group already has a signed membership");
        var authority = new GroupMembershipAuthority(_db, _identityClock);
        var verified = await authority.VerifyGenesisAsync(signedMembershipBase64, ct);
        if (verified.Op.GroupId != groupId)
            throw new InvalidMessageRequestException("Membership statement is for a different group");
        if (verified.Op.SignerUserId != callerUserId || verified.Op.SignerDeviceId != callerDeviceId)
            throw new GroupForbiddenException("Confirmation must be signed by this device");
        var current = await _db.Set<GroupMember>()
            .Where(m => m.GroupId == groupId && m.LeftAt == null)
            .Select(m => m.UserId)
            .ToListAsync(ct);
        var signedIds = verified.State.Members.Select(m => m.UserId).ToHashSet();
        if (!signedIds.Contains(callerUserId) || signedIds.Any(id => !current.Contains(id)))
            throw new InvalidMessageRequestException("Confirmation can only include current members");
        var now = DateTimeOffset.UtcNow;
        await authority.PersistAsync(groupId, verified, now, ct);
        await SaveGroupAuthorityChangesAsync(ct);
    }

    private async Task SaveGroupAuthorityChangesAsync(CancellationToken ct)
    {
        try
        {
            await _db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException ex) when (GdotChat.Application.Federation.PostgresUniqueViolation.IsUniqueViolation(ex))
        {
            _db.ChangeTracker.Clear();
            throw new GroupSyncConflictException(GroupSyncConflictException.DefaultCode, ex);
        }
    }

    public async Task<SendGroupMessageResponse> SendAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        Guid groupId,
        SendGroupMessageRequest request,
        CancellationToken ct = default)
    {
        await EnsureCurrentMemberAsync(groupId, callerUserId, ct);

        var expectedType = _groupOptions.SenderKeyMessageType > 0
            ? _groupOptions.SenderKeyMessageType
            : 4;
        if (request.MessageType != expectedType)
        {
            throw new InvalidMessageRequestException(
                $"MessageType must be {expectedType} (SenderKeyMessage)");
        }

        if (string.IsNullOrWhiteSpace(request.CiphertextBase64))
            throw new InvalidMessageRequestException("CiphertextBase64 is required");

        byte[] ciphertext;
        try { ciphertext = DtoMapper.FromBase64(request.CiphertextBase64); }
        catch (FormatException)
        {
            throw new InvalidMessageRequestException("CiphertextBase64 is not valid Base64");
        }

        if (ciphertext.Length == 0)
            throw new InvalidMessageRequestException("Ciphertext must not be empty");
        if (ciphertext.Length > _relayOptions.MaxCiphertextBytes)
        {
            throw new InvalidMessageRequestException(
                $"Ciphertext exceeds maximum of {_relayOptions.MaxCiphertextBytes} bytes");
        }

        var memberUserIds = await _db.Set<GroupMember>()
            .Where(m => m.GroupId == groupId && m.LeftAt == null)
            .Select(m => m.UserId)
            .ToListAsync(ct);

        var recipientDevices = await _db.Set<Device>()
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow)) // pending devices get nothing
            .Where(d => memberUserIds.Contains(d.UserId) && d.Id != callerDeviceId)
            .Select(d => d.Id)
            .ToListAsync(ct);

        var now = DateTimeOffset.UtcNow;
        var expires = now.AddDays(_relayOptions.EnvelopeTtlDays);
        var envelopeIds = new List<Guid>();
        var deliveredDeviceIds = new List<Guid>();

        // SEC-38: batch check per-recipient count/byte quota + per-sender sub-quota in one query.
        // Skip full devices so one offline member cannot DoS the entire group; throw 507 only if all fail.
        var usageMap = await PendingInboxQuota.GetBatchUsageAsync(_db, recipientDevices, callerDeviceId, now, ct);
        string? lastQuotaError = null;

        foreach (var recipientDeviceId in recipientDevices)
        {
            var usage = PendingInboxQuota.GetOrCreate(usageMap, recipientDeviceId);
            var quotaError = PendingInboxQuota.Check(usage, ciphertext.Length, _relayOptions, checkSenderSubQuota: true);
            if (quotaError is not null)
            {
                lastQuotaError = quotaError;
                continue;
            }
            usage.RecordAccepted(ciphertext.Length, isIdentifiedSender: true, isSealed: false);
            var id = Guid.NewGuid();
            envelopeIds.Add(id);
            deliveredDeviceIds.Add(recipientDeviceId);
            _db.Set<MessageEnvelope>().Add(new MessageEnvelope
            {
                Id = id,
                SenderDeviceId = callerDeviceId,
                RecipientDeviceId = recipientDeviceId,
                MessageType = request.MessageType,
                Ciphertext = ciphertext,
                GroupId = groupId,
                CreatedAt = now,
                ExpiresAt = expires,
            });
        }

        if (recipientDevices.Count > 0 && envelopeIds.Count == 0 && lastQuotaError is not null)
            throw new RecipientInboxFullException(lastQuotaError);

        var group = await _db.Set<ChatGroup>().FirstAsync(g => g.Id == groupId, ct);
        group.LastActivityAt = now;

        await _db.SaveChangesAsync(ct);

        // Return immediately; background worker wakes devices in batches.
        var notifyItems = new List<EnvelopeNotifyItem>(deliveredDeviceIds.Count);
        for (var i = 0; i < deliveredDeviceIds.Count; i++)
            notifyItems.Add(new EnvelopeNotifyItem(deliveredDeviceIds[i], envelopeIds[i]));

        if (!_notifyQueue.TryEnqueueMany(notifyItems))
        {
            _logger.LogWarning(
                "Envelope notify queue saturated after group send {GroupId}; fanOut={Count}. Devices still poll/sync.",
                groupId,
                notifyItems.Count);
        }

        return new SendGroupMessageResponse(groupId, envelopeIds.Count, envelopeIds);
    }

    /// <summary>
    /// Returns the user's active membership row for <paramref name="groupId"/>, or <c>null</c>
    /// when the group does not exist or the user is not a current member.
    /// </summary>
    public static Task<GroupMember?> FindCurrentMemberAsync(
        DbContext db,
        Guid groupId,
        Guid userId,
        CancellationToken ct = default) =>
        db.Set<GroupMember>()
            .AsNoTracking()
            .FirstOrDefaultAsync(m => m.GroupId == groupId && m.UserId == userId && m.LeftAt == null, ct);

    /// <summary>
    /// Ensures <paramref name="groupId"/> exists and <paramref name="userId"/> is an active member.
    /// </summary>
    public static async Task<GroupMember> EnsureCurrentMemberAsync(
        DbContext db,
        Guid groupId,
        Guid userId,
        CancellationToken ct = default)
    {
        if (!await db.Set<ChatGroup>().AsNoTracking().AnyAsync(g => g.Id == groupId, ct))
            throw new GroupNotFoundException();

        return await FindCurrentMemberAsync(db, groupId, userId, ct)
            ?? throw new NotGroupMemberException();
    }

    private Task<GroupMember> EnsureCurrentMemberAsync(
        Guid groupId,
        Guid userId,
        CancellationToken ct) =>
        EnsureCurrentMemberAsync(_db, groupId, userId, ct);

    private async Task<GroupSummaryDto> ToSummaryAsync(Guid groupId, Guid callerUserId, CancellationToken ct)
    {
        var group = await _db.Set<ChatGroup>().AsNoTracking().FirstAsync(g => g.Id == groupId, ct);
        var members = await _db.Set<GroupMember>()
            .AsNoTracking()
            .Where(m => m.GroupId == groupId && m.LeftAt == null)
            .Select(m => new { m.UserId, m.Role })
            .ToListAsync(ct);
        var mine = members.First(m => m.UserId == callerUserId);
        var ownDomain = OwnDomain;
        var routes = await _db.Set<FederatedGroupRoute>()
            .AsNoTracking()
            .Where(rt => rt.GroupId == groupId)
            .ToListAsync(ct);
        var homeServerDomain = routes.Count == 0 ? null : ResolveHomeServerDomain(routes, ownDomain);
        var memberCount = members.Count;
        if (routes.Count > 0)
        {
            var localActive = members.Select(m => m.UserId).ToHashSet();
            memberCount += DedupeRemoteRoutes(routes, ownDomain)
                .Count(kv => kv.Value.Route.LeftAt == null && !localActive.Contains(kv.Key));
        }
        return new GroupSummaryDto(
            group.Id,
            group.EncryptedMetadata is null ? null : Convert.ToBase64String(group.EncryptedMetadata),
            group.CreatedByUserId,
            group.CreatedAt,
            group.LastActivityAt,
            memberCount,
            mine.Role.ToString().ToLowerInvariant(),
            homeServerDomain);
    }

    private async Task NotifyMembershipAsync(
        Guid groupId,
        string change,
        Guid actorUserId,
        Guid? subjectUserId,
        DateTimeOffset at,
        CancellationToken ct)
    {
        var payload = new GroupMembershipChangedPayload(
            groupId, change, actorUserId, subjectUserId, at);

        // Notify all current members + subject (for removed/left so they learn immediately).
        var notifyUserIds = await _db.Set<GroupMember>()
            .Where(m => m.GroupId == groupId && m.LeftAt == null)
            .Select(m => m.UserId)
            .ToListAsync(ct);
        if (subjectUserId is Guid sid && !notifyUserIds.Contains(sid))
            notifyUserIds.Add(sid);

        var devices = await _db.Set<Device>()
            .Where(d => notifyUserIds.Contains(d.UserId) && (d.State == GdotChat.Domain.Enums.DeviceState.Active || d.State == GdotChat.Domain.Enums.DeviceState.Pending))
            .Select(d => d.Id)
            .ToListAsync(ct);

        await _notifier.NotifyGroupMembershipChangedManyAsync(devices, payload, ct);
    }
}
