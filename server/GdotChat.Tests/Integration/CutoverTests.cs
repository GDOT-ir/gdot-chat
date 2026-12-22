using System.Net;
using System.Net.Http.Json;
using GdotChat.Api.Middleware;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql;

namespace GdotChat.Tests.Integration;

/// <summary>Phase 1 step 11 API tests: version gate (426), username whitelist, DropPasswordAuth migration.</summary>
[Collection("Integration")]
public sealed class CutoverTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public CutoverTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private HttpClient RawClient(string? version)
    {
        var c = _factory.CreateClient();
        c.DefaultRequestHeaders.Remove(ClientVersionGateMiddleware.HeaderName);
        if (version is not null) c.DefaultRequestHeaders.Add(ClientVersionGateMiddleware.HeaderName, version);
        return c;
    }

    public sealed record UpgradeBody(string Error, string MinVersion);

    // ── P2-15: SignalR hubs (/hubs/*) are version-gated like /v1/* ──

    [Theory]
    [InlineData("/hubs/messages", null, null)]
    [InlineData("/hubs/notify", null, null)]
    [InlineData("/hubs/messages", "0.3.9", null)]
    [InlineData("/hubs/notify", "0.3.0", null)]
    [InlineData("/hubs/messages", null, "0.3.9")]
    [InlineData("/hubs/notify", null, "0.2.0")]
    [InlineData("/hubs/messages", "not-a-version", null)]
    [InlineData("/hubs/notify", null, "garbage")]
    [InlineData("/hubs/messages", "", "")]
    public async Task HubNegotiate_WithOldOrMissingVersion_Gets426(string hub, string? header, string? query)
    {
        using var c = RawClient(header);
        var url = hub + "/negotiate?negotiateVersion=1" + (query is null ? "" : "&" + ClientVersionGateMiddleware.QueryParamName + "=" + Uri.EscapeDataString(query));
        var r = await c.PostAsync(url, null);
        Assert.Equal(HttpStatusCode.UpgradeRequired, r.StatusCode);
        var body = (await r.Content.ReadFromJsonAsync<UpgradeBody>())!;
        Assert.Equal("UPGRADE_REQUIRED", body.Error);
        Assert.Equal("0.4.0", body.MinVersion);
    }

    [Fact]
    public async Task HubWebSocketStyleGet_WithoutVersion_Gets426()
    {
        using var c = RawClient(null);
        var r = await c.GetAsync("/hubs/messages?id=abc");
        Assert.Equal(HttpStatusCode.UpgradeRequired, r.StatusCode);
    }

    [Theory]
    [InlineData("/hubs/messages", "0.4.0", null)]
    [InlineData("/hubs/notify", "0.4.0", null)]
    [InlineData("/hubs/messages", null, "0.4.0")]
    [InlineData("/hubs/notify", null, "0.4.1")]
    [InlineData("/hubs/messages", "0.5.0", "0.1.0")] // the header wins over the query parameter
    public async Task HubNegotiate_WithCurrentVersion_PassesTheGate(string hub, string? header, string? query)
    {
        using var c = RawClient(header);
        var url = hub + "/negotiate?negotiateVersion=1" + (query is null ? "" : "&" + ClientVersionGateMiddleware.QueryParamName + "=" + Uri.EscapeDataString(query));
        var r = await c.PostAsync(url, null);
        // Past the version gate: no access token, so normal hub auth answers (401), never 426.
        Assert.NotEqual(HttpStatusCode.UpgradeRequired, r.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
    }

    [Fact]
    public void ClientVersionQueryParam_IsOnlyHonouredOnHubs()
    {
        var ctx = new Microsoft.AspNetCore.Http.DefaultHttpContext();
        ctx.Request.Path = "/v1/auth/challenge";
        ctx.Request.QueryString = new Microsoft.AspNetCore.Http.QueryString("?client_version=0.4.0");
        Assert.Null(ClientVersionGateMiddleware.SentVersion(ctx.Request));
        ctx.Request.Path = "/hubs/messages/negotiate";
        Assert.Equal("0.4.0", ClientVersionGateMiddleware.SentVersion(ctx.Request));
        Assert.True(ClientVersionGateMiddleware.IsGatedPath("/hubs/notify"));
        Assert.False(ClientVersionGateMiddleware.IsGatedPath("/v1/server/info"));
    }

    [Fact]
    public async Task QueryParam_DoesNotBypassTheGate_OnV1()
    {
        using var c = RawClient(null);
        var r = await c.PostAsJsonAsync("/v1/auth/challenge?client_version=0.4.0", new CreateChallengeRequest(Guid.NewGuid()));
        Assert.Equal(HttpStatusCode.UpgradeRequired, r.StatusCode);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("0.1.0")]
    [InlineData("0.1.99")]
    // Round 9 (list format 2): apps that predate approval policies cannot read the new lists.
    [InlineData("0.2.0")]
    [InlineData("0.2.9")]
    // Round 7 (libsignal PQXDH cutover): pre-0.4.0 apps use protocol v3 and cannot decrypt v4.
    [InlineData("0.3.0")]
    [InlineData("0.3.9")]
    [InlineData("not-a-version")]
    public async Task OldOrMissingClientVersion_Gets426_WithTheMinimumVersion(string? version)
    {
        using var c = RawClient(version);
        var r = await c.PostAsJsonAsync("/v1/auth/challenge", new CreateChallengeRequest(Guid.NewGuid()));
        Assert.Equal(HttpStatusCode.UpgradeRequired, r.StatusCode);
        var body = (await r.Content.ReadFromJsonAsync<UpgradeBody>())!;
        Assert.Equal("UPGRADE_REQUIRED", body.Error);
        Assert.Equal("0.4.0", body.MinVersion);
    }

    [Theory]
    [InlineData("0.4.0")]
    [InlineData("0.4")]
    [InlineData("0.4.1")]
    [InlineData("0.4.0-beta.1")]
    [InlineData("1.0.0+42")]
    public async Task CurrentOrNewerClientVersion_PassesTheGate(string version)
    {
        using var c = RawClient(version);
        var r = await c.PostAsJsonAsync("/v1/auth/challenge", new CreateChallengeRequest(Guid.NewGuid()));
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
    }

    [Fact]
    public async Task Gate_SkipsCorsPreflightAndNonApiPaths()
    {
        using var c = RawClient(null);
        var preflight = new HttpRequestMessage(HttpMethod.Options, "/v1/auth/challenge");
        Assert.NotEqual(HttpStatusCode.UpgradeRequired, (await c.SendAsync(preflight)).StatusCode);
        Assert.NotEqual(HttpStatusCode.UpgradeRequired, (await c.GetAsync("/not-an-api-path")).StatusCode);
    }

    [Theory]
    [InlineData("ab")]                 // too short
    [InlineData("1abc")]               // must start with a letter
    [InlineData("_abc")]
    [InlineData("has space")]
    [InlineData("dash-name")]
    [InlineData("dot.name")]
    [InlineData("emoji😀x")]
    [InlineData("аlice")]              // Cyrillic а (look-alike)
    [InlineData("abcdefghijklmnopqrstuvwxyz0123456")] // 33
    public async Task Username_OutsideTheWhitelist_IsRejected(string name)
    {
        using var acct = new KitAccount();
        var (v1, phone) = acct.Genesis();
        using var c = _factory.CreateClient();
        var r = await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v1, phone, name));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith("BAD_USERNAME", await IdentityApi.ErrorAsync(r));
        var check = (await c.GetFromJsonAsync<UsernameAvailabilityDto>($"/v1/accounts/username-available?username={Uri.EscapeDataString(name)}"))!;
        Assert.False(check.Available);
        Assert.Equal("invalid", check.Reason);
    }

    [Fact]
    public async Task Username_IsTrimmedAndLowerCased_BeforeTheWhitelist()
    {
        using var acct = new KitAccount();
        var (v1, phone) = acct.Genesis();
        var name = "  Mixed_" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant() + " ";
        using var c = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.Created, (await IdentityApi.CreateAccountAsync(c, acct.CreateRequest(v1, phone, name))).StatusCode);
        var check = (await c.GetFromJsonAsync<UsernameAvailabilityDto>($"/v1/accounts/username-available?username={Uri.EscapeDataString(name.Trim().ToLowerInvariant())}"))!;
        Assert.Equal("taken", check.Reason);
        Assert.True(UsernameRules.IsValid(UsernameRules.Normalize(name)));
    }

    /// <summary>
    /// DropPasswordAuth on its own database: password accounts (no MIK) and everything pointing at them
    /// are wiped; MIK accounts stay; a logged-out MIK device becomes LoggedOut.
    /// </summary>
    [Fact]
    public async Task DropPasswordAuthMigration_WipesPasswordAccounts_KeepsMikAccounts()
    {
        var db = "gdot_mig_" + Guid.NewGuid().ToString("N")[..12];
        var main = new NpgsqlConnectionStringBuilder(_factory.ConnectionString);
        await using (var admin = new NpgsqlConnection(main.ConnectionString))
        {
            await admin.OpenAsync();
            await using var create = new NpgsqlCommand($"CREATE DATABASE \"{db}\"", admin);
            await create.ExecuteNonQueryAsync();
        }
        var cs = new NpgsqlConnectionStringBuilder(main.ConnectionString) { Database = db }.ConnectionString;
        try
        {
            var options = new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(cs).Options;
            await using (var ctx = new AppDbContext(options))
            {
                await ctx.GetService<IMigrator>().MigrateAsync("20261206075350_LinkSessions");
                Guid legacyUser = Guid.NewGuid(), legacyDevice = Guid.NewGuid(), mikUser = Guid.NewGuid();
                Guid mikLive = Guid.NewGuid(), mikOut = Guid.NewGuid(), group = Guid.NewGuid();
                var now = DateTimeOffset.UtcNow;
                await ctx.Database.ExecuteSqlInterpolatedAsync($"""
                    INSERT INTO users ("Id","Username","PasswordHash","CreatedAt","CurrentDeviceListVersion") VALUES ({legacyUser}, 'legacy1', 'bcrypt', {now}, 0);
                    INSERT INTO users ("Id","Username","CreatedAt","MasterIdentityKey","CurrentDeviceListVersion") VALUES ({mikUser}, 'mik1', {now}, {new byte[32]}, 1);
                    INSERT INTO devices ("Id","UserId","Name","RegistrationId","IdentityKeyPublic","CreatedAt","LastSeenAt","IsActive","State") VALUES
                        ({legacyDevice}, {legacyUser}, 'p', 1, {new byte[33]}, {now}, {now}, true, 2),
                        ({mikLive}, {mikUser}, '', 2, {new byte[33]}, {now}, {now}, true, 2),
                        ({mikOut}, {mikUser}, '', 3, {new byte[33]}, {now}, {now}, false, 2);
                    INSERT INTO device_link_tokens ("Id","UserId","CreatedByDeviceId","TokenHash","CreatedAt","ExpiresAt") VALUES ({Guid.NewGuid()}, {legacyUser}, {legacyDevice}, 'h', {now}, {now});
                    """);
                await ctx.Database.ExecuteSqlInterpolatedAsync($"""
                    INSERT INTO chat_groups ("Id","CreatedByUserId","CreatedAt","LastActivityAt") VALUES ({group}, {legacyUser}, {now}, {now});
                    INSERT INTO group_members ("Id","GroupId","UserId","Role","JoinedAt") VALUES ({Guid.NewGuid()}, {group}, {legacyUser}, 1, {now}), ({Guid.NewGuid()}, {group}, {mikUser}, 0, {now});
                    INSERT INTO message_envelopes ("Id","SenderDeviceId","RecipientDeviceId","MessageType","Ciphertext","CreatedAt","ExpiresAt")
                        VALUES ({Guid.NewGuid()}, {legacyDevice}, {mikLive}, 3, {new byte[] { 1 }}, {now}, {now.AddDays(1)});
                    """);

                await ctx.GetService<IMigrator>().MigrateAsync();

                Assert.False(await ctx.Users.AnyAsync(u => u.Id == legacyUser));
                Assert.False(await ctx.Devices.AnyAsync(d => d.Id == legacyDevice));
                Assert.False(await ctx.ChatGroups.AnyAsync(g => g.Id == group));
                Assert.False(await ctx.MessageEnvelopes.AnyAsync());
                Assert.True(await ctx.Users.AnyAsync(u => u.Id == mikUser));
                Assert.Equal(DeviceState.Active, (await ctx.Devices.SingleAsync(d => d.Id == mikLive)).State);
                Assert.Equal(DeviceState.LoggedOut, (await ctx.Devices.SingleAsync(d => d.Id == mikOut)).State);
                var tables = await ctx.Database.SqlQueryRaw<string>("SELECT table_name AS \"Value\" FROM information_schema.tables WHERE table_schema = 'public'").ToListAsync();
                Assert.DoesNotContain("device_link_tokens", tables);
                var cols = await ctx.Database.SqlQueryRaw<string>("SELECT column_name AS \"Value\" FROM information_schema.columns WHERE table_name IN ('users','devices')").ToListAsync();
                Assert.DoesNotContain("PasswordHash", cols);
                Assert.DoesNotContain("IsActive", cols);
            }
        }
        finally
        {
            NpgsqlConnection.ClearAllPools();
            await using var admin = new NpgsqlConnection(main.ConnectionString);
            await admin.OpenAsync();
            await using var drop = new NpgsqlCommand($"DROP DATABASE IF EXISTS \"{db}\" WITH (FORCE)", admin);
            await drop.ExecuteNonQueryAsync();
        }
    }
}
