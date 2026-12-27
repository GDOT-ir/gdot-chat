using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;

namespace GdotChat.Application.Federation;

public sealed record FederatedGroupSyncVerifyResult(
    bool Ok,
    int StatusCode,
    string? ErrorCode,
    string? Detail,
    GroupMembershipChain.State State,
    List<GroupMembershipOpRecord> NewOps,
    IReadOnlyList<GroupMembershipOpRecord> AllVerifiedOps)
{
    public static FederatedGroupSyncVerifyResult Success(
        GroupMembershipChain.State state,
        List<GroupMembershipOpRecord> newOps,
        IReadOnlyList<GroupMembershipOpRecord> allVerifiedOps) =>
        new(true, 200, null, null, state, newOps, allVerifiedOps);

    public static FederatedGroupSyncVerifyResult Fail(int statusCode, string errorCode, string? detail = null) =>
        new(false, statusCode, errorCode, detail, GroupMembershipChain.Empty(), [], []);
}

/// <summary>
/// SEC-72 / SEC-73: Single shared verifier for federated group membership ops used by direct S2S,
/// client federation proxy, and relayed inner dispatch.
/// Enforces: field equality (groupId/epoch/signer), P-256 DskPublic signature against verified
/// device list (local StoredDeviceList or IRemoteDeviceListResolver), active device in latest list,
/// member MIK pins, v2 genesis creator domain == homeDomain, and strict GroupMembershipChain.Apply.
/// </summary>
public static class FederatedGroupSyncVerifier
{
    /// <summary>Matches RemoteDeviceListResolver.PageSize * MaxPages (64 * 16).</summary>
    public const int MaxDeviceListVersions = 1024;
    /// <summary>Hard cap on membership ops loaded per group to prevent unbounded memory use.</summary>
    public const int MaxGroupOpsPerGroup = 4096;

    public static async Task<FederatedGroupSyncVerifyResult> VerifyOpsAsync(
        DbContext db,
        Guid groupId,
        string ownDomain,
        string homeDomain,
        IReadOnlyList<FederatedGroupOpDto> incomingOps,
        IRemoteDeviceListResolver? remoteResolver,
        IdentityClock clock,
        bool requireGenesisForNewGroup,
        CancellationToken ct,
        bool allowPendingRemoteMemberMikOnHomeCreate = false)
    {
        var existingOps = await db.Set<GroupMembershipOpRecord>()
            .AsNoTracking()
            .Where(o => o.GroupId == groupId)
            .OrderBy(o => o.Epoch)
            .Take(MaxGroupOpsPerGroup + 1)
            .ToListAsync(ct);
        if (existingOps.Count > MaxGroupOpsPerGroup)
            return FederatedGroupSyncVerifyResult.Fail(409, "GROUP_OP_LIMIT_EXCEEDED", $"Group membership history exceeds maximum of {MaxGroupOpsPerGroup} ops.");

        var state = GroupMembershipChain.Empty();
        var existingByEpoch = new Dictionary<int, GroupMembershipOpRecord>(existingOps.Count);
        foreach (var ex in existingOps)
        {
            GroupMembershipCodec.Body exBody;
            try
            {
                exBody = GroupMembershipCodec.Decode(ex.Body);
                state = GroupMembershipChain.Apply(state, exBody, ex.Body);
            }
            catch (Exception exErr)
            {
                return FederatedGroupSyncVerifyResult.Fail(409, "CORRUPT_EXISTING_MEMBERSHIP_CHAIN", $"epoch {ex.Epoch}: {exErr.Message}");
            }
            existingByEpoch[ex.Epoch] = ex;
        }

        if (incomingOps.Count == 0)
        {
            if (requireGenesisForNewGroup && existingOps.Count == 0)
                return FederatedGroupSyncVerifyResult.Fail(400, "GENESIS_OP_REQUIRED", "New federated group requires a signed v2 genesis op.");
            return FederatedGroupSyncVerifyResult.Success(state, [], existingOps);
        }

        var now = clock.UtcNow;
        var nowMs = now.ToUnixTimeMilliseconds();
        var newOps = new List<GroupMembershipOpRecord>();
        var allOps = new List<GroupMembershipOpRecord>(existingOps);

        var localListCache = new Dictionary<Guid, List<ResolvedDeviceList>>();
        var remoteListCache = new Dictionary<(string Domain, Guid UserId), DeviceListResolutionResult>();

        async Task<DeviceListResolutionResult> ResolveListsAsync(Guid userId, string serverDomain)
        {
            if (!FederationDomain.TryNormalize(serverDomain, out var normDomain))
                return DeviceListResolutionResult.Fail(400, "INVALID_MEMBER_DOMAIN", serverDomain);

            if (string.Equals(normDomain, ownDomain, StringComparison.Ordinal))
            {
                if (!localListCache.TryGetValue(userId, out var localLists))
                {
                    var rows = await db.Set<StoredDeviceList>()
                        .AsNoTracking()
                        .Where(x => x.UserId == userId)
                        .OrderBy(x => x.Version)
                        .Take(MaxDeviceListVersions + 1)
                        .ToListAsync(ct);
                    if (rows.Count > MaxDeviceListVersions)
                        return DeviceListResolutionResult.Fail(409, "DEVICE_LIST_LIMIT_EXCEEDED", $"Device list history for {userId} exceeds maximum of {MaxDeviceListVersions} versions.");

                    localLists = new List<ResolvedDeviceList>(rows.Count);
                    foreach (var row in rows)
                    {
                        var decodedList = DeviceListCodec.Decode(row.Body);
                        localLists.Add(new ResolvedDeviceList(row.Version, row.IssuedAtMs, row.ListHash, row.Body, decodedList));
                    }
                    localListCache[userId] = localLists;
                }

                return localLists.Count > 0
                    ? DeviceListResolutionResult.Success(localLists)
                    : DeviceListResolutionResult.Fail(404, "SIGNER_DEVICE_LIST_NOT_FOUND", userId.ToString());
            }

            if (remoteResolver is null)
                return DeviceListResolutionResult.Fail(503, "REMOTE_DEVICE_LIST_UNAVAILABLE", normDomain);

            var key = (normDomain, userId);
            if (!remoteListCache.TryGetValue(key, out var remoteRes))
            {
                remoteRes = await remoteResolver.ResolveAsync(userId, normDomain, ct);
                remoteListCache[key] = remoteRes;
            }
            return remoteRes;
        }

        var seenBatchEpochs = new HashSet<int>();
        var orderedIncoming = incomingOps.OrderBy(o => o.Epoch).ToList();
        foreach (var op in orderedIncoming)
        {
            if (!seenBatchEpochs.Add(op.Epoch))
                return FederatedGroupSyncVerifyResult.Fail(400, "DUPLICATE_OP_EPOCH", $"epoch {op.Epoch}");

            byte[] bodyBytes;
            byte[] sigBytes;
            GroupMembershipCodec.Body decoded;
            try
            {
                bodyBytes = Convert.FromBase64String(op.BodyBase64);
                sigBytes = Convert.FromBase64String(op.SignatureBase64);
                decoded = GroupMembershipCodec.Decode(bodyBytes);
            }
            catch (Exception)
            {
                return FederatedGroupSyncVerifyResult.Fail(400, "MALFORMED_MEMBERSHIP_OP", $"epoch {op.Epoch}");
            }

            if (sigBytes.Length != 64)
                return FederatedGroupSyncVerifyResult.Fail(400, "INVALID_OP_SIGNATURE_LENGTH", $"epoch {op.Epoch}");

            if (decoded.GroupId != groupId ||
                decoded.Epoch != op.Epoch ||
                decoded.SignerUserId != op.SignerUserId ||
                decoded.SignerDeviceId != op.SignerDeviceId)
            {
                return FederatedGroupSyncVerifyResult.Fail(400, "MEMBERSHIP_OP_FIELD_MISMATCH", $"epoch {op.Epoch}");
            }

            if (existingByEpoch.TryGetValue(op.Epoch, out var existingRow))
            {
                if (!existingRow.Body.AsSpan().SequenceEqual(bodyBytes) ||
                    !existingRow.Signature.AsSpan().SequenceEqual(sigBytes))
                {
                    return FederatedGroupSyncVerifyResult.Fail(409, "MEMBERSHIP_OP_EPOCH_CONFLICT", $"epoch {op.Epoch}");
                }
                continue;
            }

            string signerDomain;
            if (decoded.Op == GroupMembershipCodec.Op.Genesis)
            {
                if (bodyBytes.Length == 0 || bodyBytes[0] != GroupMembershipCodec.Version2)
                    return FederatedGroupSyncVerifyResult.Fail(400, "GENESIS_V2_REQUIRED", "Federated group genesis must use codec version 2 with ServerDomain pins.");

                var creatorPin = decoded.Members?.FirstOrDefault(m => m.UserId == decoded.SignerUserId);
                if (creatorPin is null || string.IsNullOrWhiteSpace(creatorPin.ServerDomain) ||
                    !FederationDomain.TryNormalize(creatorPin.ServerDomain, out var creatorDomain))
                {
                    return FederatedGroupSyncVerifyResult.Fail(400, "INVALID_GENESIS_CREATOR_DOMAIN");
                }

                if (!string.Equals(creatorDomain, homeDomain, StringComparison.Ordinal))
                    return FederatedGroupSyncVerifyResult.Fail(403, "ONLY_HOME_SERVER_MAY_SYNC_GROUP", $"genesis creator domain {creatorDomain} != {homeDomain}");

                foreach (var m in decoded.Members!)
                {
                    if (string.IsNullOrWhiteSpace(m.ServerDomain) || !FederationDomain.TryNormalize(m.ServerDomain, out _))
                        return FederatedGroupSyncVerifyResult.Fail(400, "INVALID_MEMBER_DOMAIN", m.ServerDomain);
                }

                signerDomain = creatorDomain;
            }
            else
            {
                var signerMember = state.Members.FirstOrDefault(m => m.UserId == decoded.SignerUserId && m.Active);
                if (signerMember is null || string.IsNullOrWhiteSpace(signerMember.ServerDomain) ||
                    !FederationDomain.TryNormalize(signerMember.ServerDomain, out signerDomain!))
                {
                    return FederatedGroupSyncVerifyResult.Fail(403, "SIGNER_NOT_ACTIVE_MEMBER", $"epoch {op.Epoch}");
                }

                if ((decoded.Op == GroupMembershipCodec.Op.Add || decoded.Op == GroupMembershipCodec.Op.Rejoin) &&
                    decoded.SubjectServerDomain is not null &&
                    !FederationDomain.TryNormalize(decoded.SubjectServerDomain, out _))
                {
                    return FederatedGroupSyncVerifyResult.Fail(400, "INVALID_MEMBER_DOMAIN", decoded.SubjectServerDomain);
                }
            }

            var signerListsRes = await ResolveListsAsync(decoded.SignerUserId, signerDomain);
            if (!signerListsRes.Ok || signerListsRes.Lists is null || signerListsRes.Lists.Count == 0)
                return FederatedGroupSyncVerifyResult.Fail(signerListsRes.StatusCode, signerListsRes.ErrorCode ?? "SIGNER_DEVICE_LIST_UNAVAILABLE", signerListsRes.Detail);

            var signerLists = signerListsRes.Lists;
            var signedAtList = signerLists.FirstOrDefault(l => l.Version == decoded.SignerListVersion);
            if (signedAtList is null)
                return FederatedGroupSyncVerifyResult.Fail(400, "SIGNER_LIST_VERSION_NOT_FOUND", $"v{decoded.SignerListVersion}");

            var device = signedAtList.Decoded.Devices.FirstOrDefault(d => d.DeviceId == decoded.SignerDeviceId);
            if (device is null)
                return FederatedGroupSyncVerifyResult.Fail(403, "SIGNER_DEVICE_NOT_IN_LIST", decoded.SignerDeviceId.ToString());

            if (!DeviceListSignatures.IsActiveAt(device, nowMs))
                return FederatedGroupSyncVerifyResult.Fail(403, "SIGNER_DEVICE_NOT_ACTIVE", decoded.SignerDeviceId.ToString());

            if (!DeviceListSignatures.VerifyP256(device.DskPublic, GroupMembershipCodec.SigMessage(bodyBytes), sigBytes))
                return FederatedGroupSyncVerifyResult.Fail(400, "INVALID_MEMBERSHIP_SIGNATURE", $"epoch {op.Epoch}");

            var latestList = signerLists[^1];
            if (latestList.Version != signedAtList.Version)
            {
                var current = latestList.Decoded.Devices.FirstOrDefault(d => d.DeviceId == decoded.SignerDeviceId);
                if (current is null || !DeviceListSignatures.IsActiveAt(current, nowMs) ||
                    !current.DskPublic.AsSpan().SequenceEqual(device.DskPublic))
                {
                    return FederatedGroupSyncVerifyResult.Fail(403, "SIGNER_DEVICE_REVOKED", decoded.SignerDeviceId.ToString());
                }
            }

            if (decoded.Op == GroupMembershipCodec.Op.Genesis)
            {
                foreach (var m in decoded.Members!)
                {
                    FederationDomain.TryNormalize(m.ServerDomain!, out var mDom);
                    var mLists = await ResolveListsAsync(m.UserId, mDom);
                    if (!mLists.Ok || mLists.Lists is null || mLists.Lists.Count == 0)
                    {
                        var canDefer = allowPendingRemoteMemberMikOnHomeCreate &&
                            string.Equals(ownDomain, homeDomain, StringComparison.Ordinal) &&
                            !string.Equals(mDom, ownDomain, StringComparison.Ordinal) &&
                            m.UserId != decoded.SignerUserId &&
                            mLists.StatusCode == 404;
                        if (canDefer) continue;
                        return FederatedGroupSyncVerifyResult.Fail(mLists.StatusCode, mLists.ErrorCode ?? "MEMBER_DEVICE_LIST_UNAVAILABLE", m.UserId.ToString());
                    }

                    var currentMik = mLists.Lists[^1].Decoded.MikPublic;
                    if (!currentMik.AsSpan().SequenceEqual(m.Mik))
                        return FederatedGroupSyncVerifyResult.Fail(400, "MEMBER_MIK_MISMATCH", m.UserId.ToString());
                }
            }
            else if (decoded.SubjectUserId is { } subjectId && decoded.SubjectMik is not null)
            {
                var rawSubDom = decoded.SubjectServerDomain
                    ?? state.Members.FirstOrDefault(m => m.UserId == subjectId)?.ServerDomain;
                if (string.IsNullOrWhiteSpace(rawSubDom) || !FederationDomain.TryNormalize(rawSubDom, out var subDom))
                    return FederatedGroupSyncVerifyResult.Fail(400, "INVALID_MEMBER_DOMAIN", "subject serverDomain missing");

                var subLists = await ResolveListsAsync(subjectId, subDom);
                if (!subLists.Ok || subLists.Lists is null || subLists.Lists.Count == 0)
                {
                    var canDeferSub = allowPendingRemoteMemberMikOnHomeCreate &&
                        string.Equals(ownDomain, homeDomain, StringComparison.Ordinal) &&
                        !string.Equals(subDom, ownDomain, StringComparison.Ordinal) &&
                        subjectId != decoded.SignerUserId &&
                        subLists.StatusCode == 404;
                    if (!canDeferSub)
                        return FederatedGroupSyncVerifyResult.Fail(subLists.StatusCode, subLists.ErrorCode ?? "MEMBER_DEVICE_LIST_UNAVAILABLE", subjectId.ToString());
                }
                else
                {
                    var currentMik = subLists.Lists[^1].Decoded.MikPublic;
                    if (!currentMik.AsSpan().SequenceEqual(decoded.SubjectMik))
                        return FederatedGroupSyncVerifyResult.Fail(400, "MEMBER_MIK_MISMATCH", subjectId.ToString());
                }
            }

            try
            {
                state = GroupMembershipChain.Apply(state, decoded, bodyBytes);
            }
            catch (Exception chainErr)
            {
                var status = chainErr.Message is "not admin" or "signer" ? 403 : 400;
                return FederatedGroupSyncVerifyResult.Fail(status, "INVALID_MEMBERSHIP_CHAIN", $"epoch {op.Epoch}: {chainErr.Message}");
            }

            var rec = new GroupMembershipOpRecord
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                Epoch = op.Epoch,
                Body = bodyBytes,
                Signature = sigBytes,
                SignerUserId = op.SignerUserId,
                SignerDeviceId = op.SignerDeviceId,
                CreatedAt = op.CreatedAt == default ? now : op.CreatedAt,
            };
            newOps.Add(rec);
            allOps.Add(rec);
            existingByEpoch[op.Epoch] = rec;
        }

        if (requireGenesisForNewGroup && state.Epoch == 0)
            return FederatedGroupSyncVerifyResult.Fail(400, "GENESIS_OP_REQUIRED", "New federated group requires a signed v2 genesis op.");

        return FederatedGroupSyncVerifyResult.Success(state, newOps, allOps);
    }

    public static async Task SyncLocalMembersFromChainAsync(
        DbContext db,
        Guid groupId,
        string ownDomain,
        GroupMembershipChain.State state,
        DateTimeOffset now,
        CancellationToken ct)
    {
        var ownMembers = new List<GroupMembershipChain.Member>();
        foreach (var m in state.Members)
        {
            if (m.ServerDomain is not null &&
                FederationDomain.TryNormalize(m.ServerDomain, out var norm) &&
                string.Equals(norm, ownDomain, StringComparison.Ordinal))
            {
                ownMembers.Add(m);
            }
        }

        if (ownMembers.Count == 0) return;

        var ownIds = ownMembers.Select(m => m.UserId).Distinct().ToList();
        var existingUserIds = (await db.Set<User>()
            .AsNoTracking()
            .Where(u => ownIds.Contains(u.Id) && !u.IsDeleted)
            .Select(u => u.Id)
            .ToListAsync(ct))
            .ToHashSet();

        var allRows = await db.Set<GroupMember>()
            .Where(gm => gm.GroupId == groupId)
            .ToListAsync(ct);

        // PERF-39: Pick one canonical row per user (active first, then latest) so rejoin never violates partial unique index.
        var existingRows = allRows
            .GroupBy(gm => gm.UserId)
            .ToDictionary(
                g => g.Key,
                g => g.OrderByDescending(gm => gm.LeftAt == null)
                    .ThenByDescending(gm => gm.JoinedAt)
                    .ThenByDescending(gm => gm.Id)
                    .First());

        foreach (var m in ownMembers)
        {
            if (!existingUserIds.Contains(m.UserId)) continue;
            var roleEnum = m.Role == GroupMembershipCodec.Role.Admin ? GroupMemberRole.Admin : GroupMemberRole.Member;

            if (!existingRows.TryGetValue(m.UserId, out var row))
            {
                var created = new GroupMember
                {
                    GroupId = groupId,
                    UserId = m.UserId,
                    Role = roleEnum,
                    JoinedAt = now,
                    LeftAt = m.Active ? null : now,
                };
                db.Set<GroupMember>().Add(created);
                existingRows[m.UserId] = created;
            }
            else
            {
                row.Role = roleEnum;
                row.LeftAt = m.Active ? null : (row.LeftAt ?? now);
            }
        }
    }

    public static int SyncRoutesFromChain(
        DbContext db,
        Guid groupId,
        string homeDomain,
        GroupMembershipChain.State state,
        IReadOnlyList<FederatedGroupRoute> existingRoutes,
        DateTimeOffset now)
    {
        // PERF-38: Prefer active/latest row and track newly added routes so duplicate entries upsert cleanly.
        var routesByMember = new Dictionary<(Guid UserId, string Domain), FederatedGroupRoute>();
        foreach (var r in existingRoutes.OrderByDescending(x => x.LeftAt == null).ThenByDescending(x => x.JoinedAt).ThenByDescending(x => x.Id))
            routesByMember.TryAdd((r.RemoteUserId, r.RemoteServerDomain), r);

        var synced = 0;
        foreach (var m in state.Members)
        {
            if (m.ServerDomain is null || !FederationDomain.TryNormalize(m.ServerDomain, out var mDomain))
                continue;

            var role = m.Role == GroupMembershipCodec.Role.Admin ? "admin" : "member";
            if (!routesByMember.TryGetValue((m.UserId, mDomain), out var existing))
            {
                var created = new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    HomeServerDomain = homeDomain,
                    RemoteUserId = m.UserId,
                    RemoteServerDomain = mDomain,
                    Role = role,
                    JoinedAt = now,
                    LeftAt = m.Active ? null : now,
                };
                db.Set<FederatedGroupRoute>().Add(created);
                routesByMember[(m.UserId, mDomain)] = created;
            }
            else
            {
                // SEC-72: never overwrite HomeServerDomain once anchored.
                existing.Role = role;
                existing.LeftAt = m.Active ? null : (existing.LeftAt ?? now);
            }
            synced++;
        }
        return synced;
    }
}
