using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using System.Net.Http.Json;
using System.Text.Json;
using Xunit;

namespace GdotChat.Tests.Federation;

[Collection("Integration")]
public sealed class Feat34GroupFederationDomainsTests
{
    private const string LocalDomain = "home-a.test";
    private const string RemoteHomeDomain = "remote-x.test";
    private const string PeerBDomain = "peer-b.test";
    private const string PeerCDomain = "peer-c.test";

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public Feat34GroupFederationDomainsTests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private Microsoft.AspNetCore.Mvc.Testing.WebApplicationFactory<Program> CreateLocalDomainFactory() =>
        _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.ConfigureAppConfiguration((_, cfg) =>
            {
                cfg.AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["Federation:Enabled"] = "true",
                    ["Federation:ServerDomain"] = LocalDomain,
                    ["Federation:AllowPrivateAddresses"] = "true",
                    ["Federation:SigningPrivateKeyBase64"] = Convert.ToBase64String(
                        System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)),
                });
            });
        });

    [Fact]
    public async Task GroupDtos_EmitHomeServerAndMemberDomains_ForLocalMixedAndRemoteHomeGroups()
    {
        using var factory = CreateLocalDomainFactory();
        using var anon = factory.CreateClient();
        var alice = await anon.RegisterAsync();
        using var aliceClient = factory.CreateClient();
        aliceClient.SetBearer(alice.AccessToken);
        var carol = await anon.RegisterAsync();

        // 1. Purely local group (no FederatedGroupRoute rows)
        var localGroup = await SignedGroup.CreateAsync(aliceClient, alice, [carol]);

        // 2. Local-home mixed-member group (home = LocalDomain, Alice local + remote Bob@peer-b.test)
        var mixedGroup = await SignedGroup.CreateAsync(aliceClient, alice, []);
        var remoteBobId = Guid.NewGuid();

        // 3. Remote-home group (home = RemoteHomeDomain, Alice local + remote Dave@remote-x.test + Eve@peer-c.test)
        var remoteHomeGroup = await SignedGroup.CreateAsync(aliceClient, alice, []);
        var remoteDaveId = Guid.NewGuid();
        var remoteEveId = Guid.NewGuid();

        var now = DateTimeOffset.UtcNow;
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.FederatedGroupRoutes.AddRange(
                // Mixed group (local home)
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = mixedGroup.Id,
                    HomeServerDomain = LocalDomain,
                    RemoteUserId = alice.UserId,
                    RemoteServerDomain = LocalDomain,
                    Role = "admin",
                    JoinedAt = now,
                },
                // Duplicate route: older left row should lose to active row
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = mixedGroup.Id,
                    HomeServerDomain = LocalDomain,
                    RemoteUserId = remoteBobId,
                    RemoteServerDomain = PeerBDomain,
                    Role = "member",
                    JoinedAt = now.AddMinutes(-5),
                    LeftAt = now.AddMinutes(-2),
                },
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = mixedGroup.Id,
                    HomeServerDomain = LocalDomain,
                    RemoteUserId = remoteBobId,
                    RemoteServerDomain = "PEER-B.TEST",
                    Role = "member",
                    JoinedAt = now,
                },
                // Remote-home group
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = remoteHomeGroup.Id,
                    HomeServerDomain = "REMOTE-X.TEST",
                    RemoteUserId = alice.UserId,
                    RemoteServerDomain = LocalDomain,
                    Role = "member",
                    JoinedAt = now,
                },
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = remoteHomeGroup.Id,
                    HomeServerDomain = RemoteHomeDomain,
                    RemoteUserId = remoteDaveId,
                    RemoteServerDomain = RemoteHomeDomain,
                    Role = "admin",
                    JoinedAt = now.AddSeconds(-10),
                },
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = remoteHomeGroup.Id,
                    HomeServerDomain = RemoteHomeDomain,
                    RemoteUserId = remoteEveId,
                    RemoteServerDomain = PeerCDomain,
                    Role = "member",
                    JoinedAt = now,
                });
            await db.SaveChangesAsync();
        }

        // Verify POST /v1/groups returned null HomeServerDomain for purely local group
        Assert.Null(localGroup.HomeServerDomain);

        // Verify GET /v1/groups
        var page = await aliceClient.GetFromJsonAsync<GroupListPageDto>("/v1/groups", JsonOpts);
        Assert.NotNull(page);

        var localSummary = Assert.Single(page!.Items, g => g.Id == localGroup.Id);
        Assert.Null(localSummary.HomeServerDomain);
        Assert.Equal(2, localSummary.MemberCount);

        var mixedSummary = Assert.Single(page.Items, g => g.Id == mixedGroup.Id);
        Assert.Null(mixedSummary.HomeServerDomain);
        Assert.Equal(2, mixedSummary.MemberCount);

        var remoteSummary = Assert.Single(page.Items, g => g.Id == remoteHomeGroup.Id);
        Assert.Equal(RemoteHomeDomain, remoteSummary.HomeServerDomain);
        Assert.Equal(3, remoteSummary.MemberCount);

        // Verify GET /v1/groups/{id}/members for purely local group
        var localMembers = await aliceClient.GetFromJsonAsync<List<GroupMemberDto>>(
            $"/v1/groups/{localGroup.Id}/members", JsonOpts);
        Assert.NotNull(localMembers);
        Assert.Equal(2, localMembers!.Count);
        Assert.All(localMembers, m => Assert.Null(m.ServerDomain));

        // Verify GET /v1/groups/{id}/members for local-home mixed group
        var mixedMembers = await aliceClient.GetFromJsonAsync<List<GroupMemberDto>>(
            $"/v1/groups/{mixedGroup.Id}/members", JsonOpts);
        Assert.NotNull(mixedMembers);
        Assert.Equal(2, mixedMembers!.Count);
        Assert.Null(Assert.Single(mixedMembers, m => m.UserId == alice.UserId).ServerDomain);
        var bobMember = Assert.Single(mixedMembers, m => m.UserId == remoteBobId);
        Assert.Equal(PeerBDomain, bobMember.ServerDomain);
        Assert.Null(bobMember.LeftAt);

        // Verify GET /v1/groups/{id}/members for remote-home group
        var remoteMembers = await aliceClient.GetFromJsonAsync<List<GroupMemberDto>>(
            $"/v1/groups/{remoteHomeGroup.Id}/members", JsonOpts);
        Assert.NotNull(remoteMembers);
        Assert.Equal(3, remoteMembers!.Count);
        Assert.Null(Assert.Single(remoteMembers, m => m.UserId == alice.UserId).ServerDomain);
        Assert.Equal(RemoteHomeDomain, Assert.Single(remoteMembers, m => m.UserId == remoteDaveId).ServerDomain);
        Assert.Equal(PeerCDomain, Assert.Single(remoteMembers, m => m.UserId == remoteEveId).ServerDomain);
    }
}
