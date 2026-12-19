using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class Perf05QueryOptimizationTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public Perf05QueryOptimizationTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task MessageRelay_GetPendingForDeviceAsync_UsesNoTrackingProjection_AndPreservesNormalAndSealedEnvelopes()
    {
        var sender = await _factory.CreateClient().RegisterAsync();
        var recipient = await _factory.CreateClient().RegisterAsync();

        var normalId = Guid.NewGuid();
        var sealedId = Guid.NewGuid();
        var normalBytes = new byte[] { 10, 20, 30, 40 };
        var sealedBytes = new byte[] { 50, 60, 70, 80, 90 };
        var t1 = DateTimeOffset.UtcNow.AddSeconds(-2);
        var t2 = DateTimeOffset.UtcNow.AddSeconds(-1);

        await using (var seedScope = _factory.Services.CreateAsyncScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<DbContext>();
            db.Set<MessageEnvelope>().AddRange(
                new MessageEnvelope
                {
                    Id = normalId,
                    SenderDeviceId = sender.DeviceId,
                    RecipientDeviceId = recipient.DeviceId,
                    MessageType = 2,
                    Ciphertext = normalBytes,
                    CreatedAt = t1,
                    ExpiresAt = t1.AddDays(7),
                    GroupId = null,
                    Sealed = false,
                    OriginServerDomain = null,
                },
                new MessageEnvelope
                {
                    Id = sealedId,
                    SenderDeviceId = null,
                    RecipientDeviceId = recipient.DeviceId,
                    MessageType = 5,
                    Ciphertext = sealedBytes,
                    CreatedAt = t2,
                    ExpiresAt = t2.AddDays(7),
                    GroupId = null,
                    Sealed = true,
                    OriginServerDomain = "peer.example",
                });
            await db.SaveChangesAsync();
        }

        await using var scope = _factory.Services.CreateAsyncScope();
        var dbRead = scope.ServiceProvider.GetRequiredService<DbContext>();
        var relay = scope.ServiceProvider.GetRequiredService<IMessageRelayService>();

        var pending = await relay.GetPendingForDeviceAsync(recipient.DeviceId, limit: 10);

        Assert.Empty(dbRead.ChangeTracker.Entries());
        Assert.Equal(2, pending.Count);

        var normalDto = pending.Single(e => e.Id == normalId);
        Assert.Equal(sender.DeviceId, normalDto.SenderDeviceId);
        Assert.Equal(sender.UserId, normalDto.SenderUserId);
        Assert.Equal(2, normalDto.MessageType);
        Assert.Equal(Convert.ToBase64String(normalBytes), normalDto.CiphertextBase64);
        Assert.False(normalDto.Sealed);
        Assert.Null(normalDto.GroupId);
        Assert.Null(normalDto.OriginServerDomain);

        var sealedDto = pending.Single(e => e.Id == sealedId);
        Assert.Null(sealedDto.SenderDeviceId);
        Assert.Null(sealedDto.SenderUserId);
        Assert.Equal(5, sealedDto.MessageType);
        Assert.Equal(Convert.ToBase64String(sealedBytes), sealedDto.CiphertextBase64);
        Assert.True(sealedDto.Sealed);
        Assert.Null(sealedDto.GroupId);
        Assert.Equal("peer.example", sealedDto.OriginServerDomain);
    }

    [Fact]
    public async Task UserService_And_DeviceService_ReadQueries_LeaveZeroTrackedEntities()
    {
        var prefix = $"perf05_{Guid.NewGuid():N}"[..16];
        var registered = await _factory.CreateClient().RegisterAsync(TestData.CreateRegisterRequest(username: prefix));

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        var users = scope.ServiceProvider.GetRequiredService<IUserService>();
        var devices = scope.ServiceProvider.GetRequiredService<IDeviceService>();

        var byName = await users.FindByUsernameAsync(prefix);
        Assert.NotNull(byName);
        Assert.Equal(registered.UserId, byName!.Id);
        Assert.Empty(db.ChangeTracker.Entries());

        var byId = await users.GetByIdAsync(registered.UserId);
        Assert.Equal(prefix, byId.Username);
        Assert.Empty(db.ChangeTracker.Entries());

        var search = await users.SearchByUsernameAsync(prefix, limit: 10);
        Assert.Contains(search, u => u.Id == registered.UserId && u.Username == prefix);
        Assert.Empty(db.ChangeTracker.Entries());

        var list = await devices.ListDevicesForUserAsync(registered.UserId);
        Assert.Single(list);
        Assert.Equal(registered.DeviceId, list[0].DeviceId);
        Assert.Empty(db.ChangeTracker.Entries());
    }

    [Fact]
    public async Task GroupService_CreateAndAddMembers_BatchedValidation_Rejoin_Idempotency_AndNoTrackingReads()
    {
        var adminClient = _factory.CreateClient();
        var admin = await adminClient.RegisterAsync();
        adminClient.SetBearer(admin.AccessToken);

        var alice = await _factory.CreateClient().RegisterAsync();
        var bob = await _factory.CreateClient().RegisterAsync();
        var carol = await _factory.CreateClient().RegisterAsync();

        // 1. CreateAsync rejects missing user ID via batched lookup.
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var groups = scope.ServiceProvider.GetRequiredService<IGroupService>();
            var fakeMissingId = Guid.NewGuid();
            var badReq = new CreateGroupRequest([alice.UserId, fakeMissingId], null, "placeholder");
            await Assert.ThrowsAsync<UserNotFoundException>(() =>
                groups.CreateAsync(admin.UserId, admin.DeviceId, badReq));
        }

        // 2. Create real group with admin + alice.
        var created = await SignedGroup.CreateAsync(adminClient, admin, [alice]);

        // 3. AddMembersAsync rejects batch containing a missing user ID without adding bob.
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var groups = scope.ServiceProvider.GetRequiredService<IGroupService>();
            var missingId = Guid.NewGuid();
            var badAdd = new AddGroupMembersRequest([bob.UserId, missingId], ["sig1", "sig2"]);
            await Assert.ThrowsAsync<UserNotFoundException>(() =>
                groups.AddMembersAsync(admin.UserId, admin.DeviceId, created.Id, badAdd));
        }

        // Confirm bob was NOT added.
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            var groups = scope.ServiceProvider.GetRequiredService<IGroupService>();
            var members = await groups.ListMembersAsync(admin.UserId, created.Id);
            Assert.Empty(db.ChangeTracker.Entries());
            Assert.DoesNotContain(members, m => m.UserId == bob.UserId);

            var myGroups = await groups.ListMyGroupsAsync(admin.UserId);
            Assert.Empty(db.ChangeTracker.Entries());
            Assert.Contains(myGroups.Items, g => g.Id == created.Id);
        }

        // 4. Alice leaves so we can test rejoin alongside multi-add and already-active idempotency.
        var aliceClient = _factory.CreateClient();
        aliceClient.SetBearer(alice.AccessToken);
        var leaveRes = await SignedGroup.LeaveAsync(aliceClient, alice, created.Id);
        leaveRes.EnsureSuccessStatusCode();

        // Build chained multi-add: [admin (already active -> skipped), bob (new add), carol (new add), alice (rejoin)].
        var ops = await adminClient.GetFromJsonAsync<List<GroupMembershipOpDto>>($"/v1/groups/{created.Id}/membership");
        Assert.NotNull(ops);
        var last = ops!.OrderBy(o => o.Epoch).Last();
        var prevBody = Convert.FromBase64String(last.BodyBase64);
        var prevEpoch = last.Epoch;

        var sigBob = SignedGroup.SignAfter(admin, created.Id, prevBody, prevEpoch, GroupMembershipCodec.Op.Add, bob.UserId, bob, null);
        var sigCarol = SignedGroup.SignAfter(admin, created.Id, SignedGroup.BodyOf(sigBob), prevEpoch + 1, GroupMembershipCodec.Op.Add, carol.UserId, carol, null);
        var sigAliceRejoin = SignedGroup.SignAfter(admin, created.Id, SignedGroup.BodyOf(sigCarol), prevEpoch + 2, GroupMembershipCodec.Op.Rejoin, alice.UserId, alice, null);

        var multiAddReq = new AddGroupMembersRequest(
            [admin.UserId, bob.UserId, carol.UserId, alice.UserId],
            ["unused-for-already-active", sigBob, sigCarol, sigAliceRejoin]);

        var addRes = await adminClient.PostAsJsonAsync($"/v1/groups/{created.Id}/members", multiAddReq);
        addRes.EnsureSuccessStatusCode();

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            var groups = scope.ServiceProvider.GetRequiredService<IGroupService>();
            var members = await groups.ListMembersAsync(admin.UserId, created.Id);
            Assert.Empty(db.ChangeTracker.Entries());

            var activeIds = members.Where(m => m.LeftAt is null).Select(m => m.UserId).ToHashSet();
            Assert.Equal(4, activeIds.Count);
            Assert.Contains(admin.UserId, activeIds);
            Assert.Contains(alice.UserId, activeIds);
            Assert.Contains(bob.UserId, activeIds);
            Assert.Contains(carol.UserId, activeIds);
        }
    }

    [Fact]
    public async Task SweptReadServices_SealedSenderCertificate_And_SessionReset_LeaveZeroTrackedEntities()
    {
        var alice = await _factory.CreateClient().RegisterAsync();
        var bob = await _factory.CreateClient().RegisterAsync();

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        var sealedSender = scope.ServiceProvider.GetRequiredService<ISealedSenderService>();
        var sessionReset = scope.ServiceProvider.GetRequiredService<ISessionResetService>();

        var cert = await sealedSender.IssueCertificateAsync(alice.UserId, alice.DeviceId);
        Assert.False(string.IsNullOrWhiteSpace(cert.CertificateBase64));
        Assert.Empty(db.ChangeTracker.Entries());

        await sessionReset.RequestAsync(alice.UserId, alice.DeviceId, bob.DeviceId);
        Assert.Empty(db.ChangeTracker.Entries());
    }
}
