using System.Collections;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Performance;

/// <summary>
/// Performance regression guard (PERF-22 and future list-capping gaps):
///   1. Static reflection over every [HttpGet] action in GdotChat.Api.Controllers detects
///      actions returning a collection directly or a DTO carrying a collection property.
///      Every such endpoint must be classified in CollectionGetCatalog (bidirectional ratchet
///      with per-tracker-ID caps via CheckAllowlistCaps).
///   2. Real-PostgreSQL tests seed more rows than the cap for key list endpoints and assert
///      the response is capped (or record known unbounded behavior under its allow-list ID).
/// </summary>
[Collection("Integration")]
public sealed class UnboundedListGuardsTests
{
    public enum ListStatus
    {
        Capped,
        BoundedByDomain,
        ExemptStreaming,
        UnboundedAllowlisted,
    }

    public sealed record CatalogEntry(ListStatus Status, string TrackerId, int? MaxItems, string Reason);

    public static readonly IReadOnlyDictionary<string, CatalogEntry> CollectionGetCatalog =
        new Dictionary<string, CatalogEntry>(StringComparer.Ordinal)
        {
            // Capped with explicit pagination / Take limit.
            ["GroupsController.ListMineAsync"] = new(ListStatus.Capped, "OK", 100, "Cursor-paginated GroupListPageDto clamped to max 100."),
            ["MessagesController.GetPendingAsync"] = new(ListStatus.Capped, "OK", 100, "Clamped via Math.Clamp(limit, 1, 100)."),
            ["UsersController.SearchAsync"] = new(ListStatus.Capped, "OK", 30, "Clamped via Math.Clamp(limit, 1, 30) in UserService.SearchByUsernameAsync."),

            // Streaming exemption (PERF-19).
            ["AccountsController.ExportMeAsync"] = new(ListStatus.ExemptStreaming, "PERF-19", null, "Streams GDPR export JSON directly to Response.Body with REPEATABLE READ snapshot."),

            // PERF-22: paginated/capped group membership ops and member lists (see GroupOpsPaginationPerf22Tests).
            ["GroupsController.ListOpsAsync"] = new(ListStatus.Capped, "OK", 200, "Paginated via afterEpoch/limit clamped to 1..200 (default 200) with X-Has-More / X-Next-After-Epoch headers."),
            ["GroupsController.ListMembersAsync"] = new(ListStatus.Capped, "OK", GroupService.DefaultMaxMembers, "Active-first member list hard-capped at GroupService.MaxMembers (default 256)."),
            ["S2SFederationController.GetGroupOpsAsync"] = new(ListStatus.Capped, "OK", 200, "Paginated via afterEpoch/limit clamped to 1..200 (default 200) with headers and HasMore/NextAfterEpoch; member routes capped at DefaultMaxMembers."),
            ["S2SFederationController.GetUserDeviceListsAsync"] = new(ListStatus.Capped, "OK", 64, "Paginated via fromVersion/limit clamped to 1..64 with HasMore flag (SEC-73)."),
            ["FederationProxyController.GetGroupOpsAsync"] = new(ListStatus.Capped, "OK", 200, "Paginated local and proxied ops via afterEpoch/limit clamped to 1..200 (default 200) with headers and HasMore/NextAfterEpoch."),

            // Bounded by account/device/group domain invariants (explicitly reviewed).
            ["DevicesController.ListMyDevicesAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "Per-user device list (small domain bound)."),
            ["UsersController.GetSealedCapabilitiesAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "Active devices belonging to one user."),
            ["AccountsController.GetAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "Device-list chain versions for one user (low-frequency identity updates)."),
            ["LinkSessionsController.CosignRequestsAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "Unexpired pending cosign requests for caller's active device."),
            ["S2SFederationController.GetPreKeysAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "Prekey bundles for one user's active devices."),
            ["FederationProxyController.GetPreKeysAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "Proxies prekey bundles for one remote user's active devices."),
            ["AttachmentsController.GetStatusAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "UploadedChunks bounded by MaxSizeBytes / ChunkSizeBytes."),
            ["SealedSenderController.GetAnonymousAttachmentStatusAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "UploadedChunks bounded by MaxSizeBytes / ChunkSizeBytes."),
            ["FederationProxyController.GetStatus"] = new(ListStatus.BoundedByDomain, "OK", null, "Static configured federation peer list."),
            ["KtController.CheckpointAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "Witness cosignatures bounded by configured witness set."),
            ["KtController.ConsistencyAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "O(log N) Merkle consistency proof."),
            ["KtController.InclusionAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "O(log N) Merkle audit path + configured witnesses."),
            ["KtController.PublicConsistencyAsync"] = new(ListStatus.BoundedByDomain, "OK", null, "O(log N) Merkle consistency proof."),
            ["ServerInfoController.GetInfo"] = new(ListStatus.BoundedByDomain, "OK", null, "Static TLS pin rotations and CA pins configuration."),
            ["WellKnownFederationController.GetInfo"] = new(ListStatus.BoundedByDomain, "OK", null, "Static federation discovery metadata."),
            ["WellKnownFederationController.GetWellKnown"] = new(ListStatus.BoundedByDomain, "OK", null, "Static /.well-known federation discovery metadata."),
        };

    private static readonly IReadOnlyDictionary<string, int> AllowlistCaps =
        new Dictionary<string, int>(StringComparer.Ordinal);

    private readonly Integration.GdotChatWebApplicationFactory _factory;

    public UnboundedListGuardsTests(Integration.GdotChatWebApplicationFactory factory) => _factory = factory;

    private static bool IsCollectionType(Type t)
    {
        if (t == typeof(string) || t == typeof(byte[])) return false;
        if (t.IsArray) return true;
        if (t.IsGenericType)
        {
            var def = t.GetGenericTypeDefinition();
            if (def == typeof(IEnumerable<>) || def == typeof(IReadOnlyCollection<>)
                || def == typeof(IReadOnlyList<>) || def == typeof(ICollection<>)
                || def == typeof(IList<>) || def == typeof(List<>))
                return true;
        }
        return typeof(IEnumerable).IsAssignableFrom(t) && t != typeof(string) && t != typeof(byte[]);
    }

    private static Type? UnwrapActionResultPayload(MethodInfo method)
    {
        var ret = method.ReturnType;
        if (ret.IsGenericType && ret.GetGenericTypeDefinition() == typeof(Task<>))
            ret = ret.GetGenericArguments()[0];
        if (ret.IsGenericType && ret.GetGenericTypeDefinition() == typeof(ValueTask<>))
            ret = ret.GetGenericArguments()[0];
        if (ret.IsGenericType && ret.GetGenericTypeDefinition() == typeof(ActionResult<>))
            return ret.GetGenericArguments()[0];

        // Also check [ProducesResponseType(typeof(T), 200)] (used by streaming actions like ExportMeAsync).
        var prod = method.GetCustomAttributes<ProducesResponseTypeAttribute>(inherit: true)
            .FirstOrDefault(a => a.StatusCode == 200 && a.Type is not null && a.Type != typeof(void));
        return prod?.Type;
    }

    private static bool ContainsCollectionPayload(Type payloadType)
    {
        if (IsCollectionType(payloadType)) return true;
        if (payloadType.IsPrimitive || payloadType.IsEnum || payloadType == typeof(string) || payloadType == typeof(byte[]))
            return false;
        // Inspect public instance properties one level deep (DTOs wrapping Lists/Arrays).
        return payloadType.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Any(p => IsCollectionType(p.PropertyType));
    }

    public static IReadOnlyList<string> DiscoverCollectionGetEndpoints(IEnumerable<Type> controllerTypes)
    {
        var found = new List<string>();
        foreach (var ctrl in controllerTypes.OrderBy(c => c.Name, StringComparer.Ordinal))
        {
            if (ctrl.IsAbstract || !typeof(ControllerBase).IsAssignableFrom(ctrl))
                continue;
            foreach (var method in ctrl.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                         .OrderBy(m => m.Name, StringComparer.Ordinal))
            {
                if (!method.GetCustomAttributes<HttpGetAttribute>(inherit: true).Any())
                    continue;
                var payload = UnwrapActionResultPayload(method);
                if (payload is not null && ContainsCollectionPayload(payload))
                    found.Add($"{ctrl.Name}.{method.Name}");
            }
        }
        return found.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();
    }

    [Fact]
    public void AllCollectionGetEndpoints_AreClassifiedAndCapped()
    {
        var controllers = typeof(GroupsController).Assembly.GetTypes()
            .Where(t => !t.IsAbstract && typeof(ControllerBase).IsAssignableFrom(t))
            .ToArray();

        var discovered = DiscoverCollectionGetEndpoints(controllers).ToHashSet(StringComparer.Ordinal);
        var catalogKeys = CollectionGetCatalog.Keys.ToHashSet(StringComparer.Ordinal);

        var unclassified = discovered.Except(catalogKeys, StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();
        var stale = catalogKeys.Except(discovered, StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();

        Assert.True(unclassified.Count == 0,
            $"Unclassified collection GET endpoint(s): {string.Join(", ", unclassified)}");
        Assert.True(stale.Count == 0,
            $"Stale CollectionGetCatalog entries: {string.Join(", ", stale)}");

        var allowlistedIds = CollectionGetCatalog.Values
            .Where(v => v.Status == ListStatus.UnboundedAllowlisted)
            .Select(v => v.TrackerId);
        var capIssues = Security.EndpointSecurityGuardsTests.CheckAllowlistCaps(allowlistedIds, AllowlistCaps);
        Assert.True(capIssues.Count == 0,
            $"Unbounded-list allow-list cap issues: {string.Join("; ", capIssues)}");
    }

    [Fact]
    public async Task LivePostgres_CappedListEndpoints_EnforceMaxPageSize()
    {
        var suffix = Guid.NewGuid().ToString("N")[..8];
        using var setup = _factory.CreateClient();
        var alice = await setup.RegisterAsync(TestData.CreateRegisterRequest($"ula_{suffix}"));
        var bob = await setup.RegisterAsync(TestData.CreateRegisterRequest($"ulb_{suffix}"));
        using var aliceClient = TestFlows.ClientFor(_factory, alice);

        // Seed 120 pending envelopes directly into PostgreSQL for Alice's device and assert GET /v1/messages/pending?limit=999 caps at 100.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            var envs = Enumerable.Range(0, 120).Select(i => new MessageEnvelope
            {
                Id = Guid.NewGuid(),
                RecipientDeviceId = alice.DeviceId,
                SenderDeviceId = bob.DeviceId,
                MessageType = 2,
                Ciphertext = [1, 2, 3, (byte)(i % 250)],
                CreatedAt = now.AddSeconds(-120 + i),
                ExpiresAt = now.AddDays(7),
            }).ToList();
            db.MessageEnvelopes.AddRange(envs);

            // Seed 65 groups where Alice is an active member.
            var groups = new List<ChatGroup>();
            var members = new List<GroupMember>();
            for (var i = 0; i < 65; i++)
            {
                var gid = Guid.NewGuid();
                groups.Add(new ChatGroup
                {
                    Id = gid,
                    CreatedByUserId = alice.UserId,
                    CreatedAt = now.AddMinutes(-100 + i),
                    LastActivityAt = now.AddMinutes(-100 + i),
                });
                members.Add(new GroupMember
                {
                    GroupId = gid,
                    UserId = alice.UserId,
                    Role = GroupMemberRole.Admin,
                    JoinedAt = now.AddMinutes(-100 + i),
                });
            }
            db.ChatGroups.AddRange(groups);
            db.GroupMembers.AddRange(members);

            // Seed 35 searchable users.
            var prefix = $"ulq{suffix}";
            var extraUsers = Enumerable.Range(0, 35).Select(i => new User
            {
                Id = Guid.NewGuid(),
                Username = $"{prefix}_{i:D2}",
                MasterIdentityKey = System.Security.Cryptography.RandomNumberGenerator.GetBytes(32),
                CreatedAt = now,
            }).ToList();
            db.Users.AddRange(extraUsers);

            await db.SaveChangesAsync();
        }

        // 1. Messages pending must clamp limit=999 -> 100.
        var pendingResp = await aliceClient.GetAsync("/v1/messages/pending?limit=999");
        pendingResp.EnsureSuccessStatusCode();
        using (var doc = JsonDocument.Parse(await pendingResp.Content.ReadAsStringAsync()))
        {
            Assert.True(doc.RootElement.GetArrayLength() == 100,
                $"Expected /v1/messages/pending?limit=999 to return 100 rows, got {doc.RootElement.GetArrayLength()}");
        }

        // 2. Groups list must clamp limit=999 -> <= 100 (and default limit=50 returns 50 + nextCursor).
        var groupsResp = await aliceClient.GetAsync("/v1/groups?limit=999");
        groupsResp.EnsureSuccessStatusCode();
        using (var doc = JsonDocument.Parse(await groupsResp.Content.ReadAsStringAsync()))
        {
            var items = doc.RootElement.GetProperty("items");
            Assert.True(items.GetArrayLength() <= 65 && items.GetArrayLength() > 0);
        }
        var groupsDefault = await aliceClient.GetAsync("/v1/groups");
        groupsDefault.EnsureSuccessStatusCode();
        using (var doc = JsonDocument.Parse(await groupsDefault.Content.ReadAsStringAsync()))
        {
            var items = doc.RootElement.GetProperty("items");
            Assert.True(items.GetArrayLength() <= 50,
                $"Expected default /v1/groups page <= 50, got {items.GetArrayLength()}");
            Assert.True(doc.RootElement.TryGetProperty("nextCursor", out var cur) && cur.ValueKind == JsonValueKind.String);
        }

        // 3. User search must clamp limit=999 -> 30.
        var searchResp = await aliceClient.GetAsync($"/v1/users/search?q=ulq{suffix}&limit=999");
        searchResp.EnsureSuccessStatusCode();
        using (var doc = JsonDocument.Parse(await searchResp.Content.ReadAsStringAsync()))
        {
            var count = doc.RootElement.GetArrayLength();
            Assert.True(count == 30,
                $"Expected /v1/users/search?limit=999 to cap at 30 (seeded 35), got {count}");
        }
    }

    // --- Positive & negative synthetic reflection tests ---
    private sealed record SyntheticListDto(List<string> Items);
    private sealed record SyntheticScalarDto(int Count, string Name);

    [ApiController]
    private sealed class SyntheticListController : ControllerBase
    {
        [HttpGet("direct-list")]
        public Task<ActionResult<IReadOnlyList<string>>> DirectList() => throw new NotImplementedException();

        [HttpGet("dto-with-list")]
        public ActionResult<SyntheticListDto> DtoWithList() => throw new NotImplementedException();

        [HttpGet("scalar")]
        public ActionResult<SyntheticScalarDto> Scalar() => throw new NotImplementedException();

        [HttpGet("bytes")]
        public ActionResult<byte[]> Bytes() => throw new NotImplementedException();

        [HttpPost("post-list")]
        public ActionResult<IReadOnlyList<string>> PostList() => throw new NotImplementedException();
    }

    [Fact]
    public void SyntheticController_DetectsOnlyCollectionGetEndpoints()
    {
        var found = DiscoverCollectionGetEndpoints([typeof(SyntheticListController)]);
        Assert.Equal(
            ["SyntheticListController.DirectList", "SyntheticListController.DtoWithList"],
            found);
    }

    // --- Guard #3 (PERF-48 / PERF-49): no unbounded materializers on append-only server tables ---
    private static readonly string[] AppendOnlyMaterializers =
    [
        ".ToListAsync(",
        ".ToArrayAsync(",
        ".ToDictionaryAsync(",
        ".ToHashSetAsync(",
        ".AsAsyncEnumerable(",
    ];

    private static readonly Regex AppendOnlySourcePattern = new(
        @"\b(StoredDeviceLists|GroupMembershipOps|MessageEnvelopes|FederatedOutbox|RelaySeenEntries|KtTreeNodes|KtWitnessCosignatures|RefreshTokens)\b|\bSet<\s*(StoredDeviceList|GroupMembershipOpRecord|MessageEnvelope|FederatedOutboxItem|RelaySeenEntry|KtTreeNode|KtWitnessCosignature|RefreshToken)\s*>\s*\(\s*\)",
        RegexOptions.Compiled);

    private static readonly Regex LocalDbSetAliasPattern = new(
        @"\bvar\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[A-Za-z_][A-Za-z0-9_.]*\.(?:StoredDeviceLists|GroupMembershipOps|MessageEnvelopes|FederatedOutbox|RelaySeenEntries|KtTreeNodes|KtWitnessCosignatures|RefreshTokens|Set<\s*(?:StoredDeviceList|GroupMembershipOpRecord|MessageEnvelope|FederatedOutboxItem|RelaySeenEntry|KtTreeNode|KtWitnessCosignature|RefreshToken)\s*>\s*\(\s*\))\s*;",
        RegexOptions.Compiled);

    private static readonly Regex BlockOrLineCommentPattern = new(
        @"/\*[\s\S]*?\*/|//[^\r\n]*",
        RegexOptions.Compiled);

    private static string FindRepoServerRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName, "server");
            if (Directory.Exists(candidate) && Directory.Exists(Path.Combine(candidate, "GdotChat.Api")))
                return candidate;
            dir = dir.Parent;
        }
        throw new DirectoryNotFoundException("Could not locate server/ directory from " + AppContext.BaseDirectory);
    }

    public static IReadOnlyList<string> FindUnboundedAppendOnlyToListAsyncInSource(string source, string fileLabel)
    {
        var cleaned = BlockOrLineCommentPattern.Replace(source, match =>
            new string('\n', match.Value.Count(c => c == '\n')));

        var aliases = new HashSet<string>(StringComparer.Ordinal);
        foreach (Match m in LocalDbSetAliasPattern.Matches(cleaned))
        {
            var name = m.Groups[1].Value;
            var stmt = m.Value;
            if (!AppendOnlyMaterializers.Any(mat => stmt.Contains(mat[..^1], StringComparison.Ordinal)) &&
                !stmt.Contains("FirstOrDefaultAsync", StringComparison.Ordinal) &&
                !stmt.Contains("AnyAsync", StringComparison.Ordinal))
            {
                aliases.Add(name);
            }
        }

        var violations = new List<string>();
        foreach (var mat in AppendOnlyMaterializers)
        {
            var idx = 0;
            while ((idx = cleaned.IndexOf(mat, idx, StringComparison.Ordinal)) >= 0)
            {
                var start = idx;
                while (start > 0 && cleaned[start - 1] != ';' && cleaned[start - 1] != '{' && cleaned[start - 1] != '}')
                {
                    start--;
                }
                var chain = cleaned[start..(idx + mat.Length)];

                var touchesAppendOnly = AppendOnlySourcePattern.IsMatch(chain);
                if (!touchesAppendOnly && aliases.Count > 0)
                {
                    foreach (var alias in aliases)
                    {
                        if (Regex.IsMatch(chain, @"\b" + Regex.Escape(alias) + @"\b"))
                        {
                            touchesAppendOnly = true;
                            break;
                        }
                    }
                }

                var line = cleaned[..idx].Count(c => c == '\n') + 1;
                var hasRawSqlLimitMarker = false;
                if (chain.Contains("FromSqlRaw(", StringComparison.Ordinal))
                {
                    var rawLines = source.Split('\n');
                    var lo = Math.Max(0, line - 3);
                    var hi = Math.Min(rawLines.Length, line);
                    for (var li = lo; li < hi; li++)
                    {
                        if (rawLines[li].Contains("perf-guard-allow: sql-limit", StringComparison.Ordinal))
                        {
                            hasRawSqlLimitMarker = true;
                            break;
                        }
                    }
                }
                if (touchesAppendOnly && !chain.Contains(".Take(", StringComparison.Ordinal) && !hasRawSqlLimitMarker)
                {
                    violations.Add($"{fileLabel}:{line}");
                }

                idx += mat.Length;
            }
        }
        return violations.Distinct(StringComparer.Ordinal).OrderBy(v => v, StringComparer.Ordinal).ToList();
    }

    public static IReadOnlyList<string> FindUnboundedAppendOnlyToListAsync(string serverRoot)
    {
        var skippedDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "bin", "obj", "Migrations", "GdotChat.Tests", "node_modules",
        };
        var violations = new List<string>();
        foreach (var file in Directory.EnumerateFiles(serverRoot, "*.cs", SearchOption.AllDirectories))
        {
            var rel = Path.GetRelativePath(serverRoot, file).Replace('\\', '/');
            var parts = rel.Split('/');
            if (parts.Any(p => skippedDirs.Contains(p))) continue;
            var src = File.ReadAllText(file);
            violations.AddRange(FindUnboundedAppendOnlyToListAsyncInSource(src, rel));
        }
        return violations.OrderBy(v => v, StringComparer.Ordinal).ToList();
    }

    [Fact]
    public void AppendOnlyTables_HaveNoUnboundedToListAsyncQueries()
    {
        var violations = FindUnboundedAppendOnlyToListAsync(FindRepoServerRoot());
        Assert.True(
            violations.Count == 0,
            "Unbounded materializer on append-only server table(s) (PERF-48/49 Guard #3 — add .Take(...)):\n  "
            + string.Join("\n  ", violations));
    }

    [Fact]
    public void AppendOnlyGuard_CatchesUnboundedAndAllowsBoundedQueries()
    {
        const string badSample = @"
            var a = await _db.StoredDeviceLists.Where(x => x.UserId == id).ToListAsync(ct);
            var b = await db.Set<GroupMembershipOpRecord>().OrderBy(o => o.Epoch).ToListAsync(ct);
            var lists = _db.Set<StoredDeviceList>();
            var c = await lists.AsNoTracking().Where(x => x.UserId == id).ToListAsync(ct);
            var d = await _db.MessageEnvelopes.Where(e => e.IdempotencyKey != null).ToListAsync(ct);
        ";
        var bad = FindUnboundedAppendOnlyToListAsyncInSource(badSample, "Bad.cs");
        Assert.Equal(4, bad.Count);

        const string goodSample = @"
            var a = await _db.StoredDeviceLists.Where(x => x.UserId == id).Take(1025).ToListAsync(ct);
            var b = await db.Set<GroupMembershipOpRecord>().OrderBy(o => o.Epoch).Take(4097).ToListAsync(ct);
            var lists = _db.Set<StoredDeviceList>();
            var c = await lists.AsNoTracking().Where(x => x.UserId == id).Take(10).ToListAsync(ct);
            var d = await _db.MessageEnvelopes.Where(e => e.IdempotencyKey != null).Take(100).ToListAsync(ct);
            var e = await _db.Set<GroupMember>().Where(m => m.GroupId == gid).ToListAsync(ct);
            var rows = await _db.Set<StoredDeviceList>().Take(5).ToListAsync(ct);
            var otherRows = await _db.Set<Device>().Where(d => d.UserId == id).ToListAsync(ct);
            // _db.MessageEnvelopes.Where(x => true).ToListAsync(ct);
        ";
        Assert.Empty(FindUnboundedAppendOnlyToListAsyncInSource(goodSample, "Good.cs"));
    }

    [Fact]
    public void AppendOnlyGuard_CatchesNewMaterializersAndTables_Perf49()
    {
        const string badSample = @"
            var a = await _db.FederatedOutbox.Where(x => x.Status == s).ToArrayAsync(ct);
            var b = await _db.RelaySeenEntries.ToDictionaryAsync(x => x.RelayId, ct);
            var c = await _db.KtTreeNodes.Select(x => x.NodeHash).ToHashSetAsync(ct);
            var d = _db.KtWitnessCosignatures.Where(x => x.Epoch > 0).AsAsyncEnumerable();
            var e = await _db.Set<RefreshToken>().Where(x => x.UserId == uid).ToListAsync(ct);
            var tokens = _db.RefreshTokens;
            var f = await tokens.Where(x => x.UserId == uid).ToArrayAsync(ct);
        ";
        var bad = FindUnboundedAppendOnlyToListAsyncInSource(badSample, "BadPerf49.cs");
        Assert.Equal(6, bad.Count);

        const string goodSample = @"
            var a = await _db.FederatedOutbox.Where(x => x.Status == s).Take(50).ToArrayAsync(ct);
            var b = await _db.RelaySeenEntries.Take(100).ToDictionaryAsync(x => x.RelayId, ct);
            var c = await _db.KtTreeNodes.Take(200).Select(x => x.NodeHash).ToHashSetAsync(ct);
            var d = _db.KtWitnessCosignatures.Where(x => x.Epoch > 0).Take(10).AsAsyncEnumerable();
            var e = await _db.Set<RefreshToken>().Where(x => x.UserId == uid).Take(100).ToListAsync(ct);
            var f = await _db.Users.ToArrayAsync(ct);
        ";
        Assert.Empty(FindUnboundedAppendOnlyToListAsyncInSource(goodSample, "GoodPerf49.cs"));
    }
}

