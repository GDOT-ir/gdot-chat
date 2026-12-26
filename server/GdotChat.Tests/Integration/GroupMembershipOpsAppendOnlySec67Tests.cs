using System.Text;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-67: Verifies group_membership_ops is enforced as append-only by PostgreSQL triggers
/// reusing gdot_reject_append_only_change() (blocks UPDATE, DELETE, TRUNCATE, and cascade delete).
/// </summary>
[Collection("Integration")]
public sealed class GroupMembershipOpsAppendOnlySec67Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public GroupMembershipOpsAppendOnlySec67Tests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    [Fact]
    public async Task RealPostgres_GroupMembershipOps_AllowsInsert_RejectsUpdateDeleteTruncateAndCascade()
    {
        using var anon = _factory.CreateClient();
        var creator = await anon.RegisterAsync();

        var groupId = Guid.NewGuid();
        var opId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.ChatGroups.Add(new ChatGroup
            {
                Id = groupId,
                EncryptedMetadata = Encoding.UTF8.GetBytes("SEC67_META"),
                CreatedByUserId = creator.UserId,
                CreatedAt = now,
                LastActivityAt = now,
            });
            db.GroupMembershipOps.Add(new GroupMembershipOpRecord
            {
                Id = opId,
                GroupId = groupId,
                Epoch = 1,
                Body = Encoding.UTF8.GetBytes("GENESIS_BODY"),
                Signature = GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("sec67-epoch-1", Encoding.UTF8.GetBytes("GENESIS_BODY")),
                SignerUserId = creator.UserId,
                SignerDeviceId = creator.DeviceId,
                CreatedAt = now,
            });
            await db.SaveChangesAsync();
        }

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var ex = await Assert.ThrowsAnyAsync<Exception>(() =>
                db.Database.ExecuteSqlAsync($"UPDATE group_membership_ops SET \"Epoch\" = 2 WHERE \"Id\" = {opId}"));
            Assert.Contains("append-only", ex.ToString(), StringComparison.OrdinalIgnoreCase);
        }

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var ex = await Assert.ThrowsAnyAsync<Exception>(() =>
                db.Database.ExecuteSqlAsync($"DELETE FROM group_membership_ops WHERE \"Id\" = {opId}"));
            Assert.Contains("append-only", ex.ToString(), StringComparison.OrdinalIgnoreCase);
        }

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var ex = await Assert.ThrowsAnyAsync<Exception>(() =>
                db.Database.ExecuteSqlAsync($"DELETE FROM chat_groups WHERE \"Id\" = {groupId}"));
            Assert.Contains("append-only", ex.ToString(), StringComparison.OrdinalIgnoreCase);
        }

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var ex = await Assert.ThrowsAnyAsync<Exception>(() =>
                db.Database.ExecuteSqlRawAsync("TRUNCATE group_membership_ops"));
            Assert.Contains("append-only", ex.ToString(), StringComparison.OrdinalIgnoreCase);
        }

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.GroupMembershipOps.Add(new GroupMembershipOpRecord
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                Epoch = 2,
                Body = Encoding.UTF8.GetBytes("EPOCH_2_BODY"),
                Signature = GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("sec67-epoch-2", Encoding.UTF8.GetBytes("EPOCH_2_BODY")),
                SignerUserId = creator.UserId,
                SignerDeviceId = creator.DeviceId,
                CreatedAt = now.AddSeconds(1),
            });
            await db.SaveChangesAsync();
            var epochs = await db.GroupMembershipOps.AsNoTracking()
                .Where(o => o.GroupId == groupId)
                .OrderBy(o => o.Epoch)
                .Select(o => o.Epoch)
                .ToListAsync();
            Assert.Equal([1, 2], epochs);
        }
    }
}
