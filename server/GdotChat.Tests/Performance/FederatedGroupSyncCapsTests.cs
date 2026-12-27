using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;

namespace GdotChat.Tests.Performance;

public sealed class FederatedGroupSyncCapsTests
{
    private static AppDbContext CreateInMemoryDb()
    {
        var opts = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase("perf48-" + Guid.NewGuid().ToString("N"))
            .Options;
        return new AppDbContext(opts);
    }

    private static byte[] SignOpBody(byte[] body)
    {
        using var ecdsa = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        return ecdsa.SignData(GroupMembershipCodec.SigMessage(body), HashAlgorithmName.SHA256);
    }

    [Fact]
    public async Task VerifyOpsAsync_FailsClosed_WhenGroupOpsExceedCap()
    {
        await using var db = CreateInMemoryDb();
        var groupId = Guid.NewGuid();
        var signerUserId = Guid.NewGuid();
        var signerDeviceId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;
        var sig = SignOpBody([1]);

        var rows = new List<GroupMembershipOpRecord>(FederatedGroupSyncVerifier.MaxGroupOpsPerGroup + 1);
        for (var epoch = 1; epoch <= FederatedGroupSyncVerifier.MaxGroupOpsPerGroup + 1; epoch++)
        {
            rows.Add(new GroupMembershipOpRecord
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                Epoch = epoch,
                Body = [1],
                Signature = sig,
                SignerUserId = signerUserId,
                SignerDeviceId = signerDeviceId,
                CreatedAt = now,
            });
        }
        db.GroupMembershipOps.AddRange(rows);
        await db.SaveChangesAsync();

        var res = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db,
            groupId,
            "server-a.example",
            "server-a.example",
            [],
            remoteResolver: null,
            new IdentityClock(),
            requireGenesisForNewGroup: false,
            CancellationToken.None);

        Assert.False(res.Ok);
        Assert.Equal(409, res.StatusCode);
        Assert.Equal("GROUP_OP_LIMIT_EXCEEDED", res.ErrorCode);
    }

    [Fact]
    public async Task VerifyOpsAsync_FailsClosed_WhenLocalDeviceListsExceedCap()
    {
        await using var db = CreateInMemoryDb();
        var groupId = Guid.NewGuid();
        var userId = Guid.NewGuid();
        var deviceId = Guid.NewGuid();
        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        var lists = new List<StoredDeviceList>(FederatedGroupSyncVerifier.MaxDeviceListVersions + 1);
        for (long version = 1; version <= FederatedGroupSyncVerifier.MaxDeviceListVersions + 1; version++)
        {
            lists.Add(new StoredDeviceList
            {
                Id = Guid.NewGuid(),
                UserId = userId,
                Version = version,
                PrevHash = new byte[32],
                ListHash = new byte[32],
                Body = [1],
                SignerKind = 1,
                SignedEnvelope = [1],
                IssuedAtMs = nowMs,
            });
        }
        db.Set<StoredDeviceList>().AddRange(lists);
        await db.SaveChangesAsync();

        var bodyBytes = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            GroupId: groupId,
            Epoch: 1,
            PrevHash: new byte[32],
            Op: GroupMembershipCodec.Op.Genesis,
            SignerUserId: userId,
            SignerDeviceId: deviceId,
            SignerListVersion: 1,
            Members: [new GroupMembershipCodec.MemberPin(userId, GroupMembershipCodec.Role.Admin, new byte[32], "server-a.example")],
            SubjectUserId: null,
            SubjectMik: null,
            SuccessorUserId: null,
            SubjectServerDomain: null));

        var sig = SignOpBody(bodyBytes);
        var incoming = new[]
        {
            new FederatedGroupOpDto(
                Epoch: 1,
                BodyBase64: Convert.ToBase64String(bodyBytes),
                SignatureBase64: Convert.ToBase64String(sig),
                SignerUserId: userId,
                SignerDeviceId: deviceId,
                CreatedAt: DateTimeOffset.UtcNow),
        };

        var res = await FederatedGroupSyncVerifier.VerifyOpsAsync(
            db,
            groupId,
            "server-a.example",
            "server-a.example",
            incoming,
            remoteResolver: null,
            new IdentityClock(),
            requireGenesisForNewGroup: true,
            CancellationToken.None);

        Assert.False(res.Ok);
        Assert.Equal(409, res.StatusCode);
        Assert.Equal("DEVICE_LIST_LIMIT_EXCEEDED", res.ErrorCode);
    }
}
