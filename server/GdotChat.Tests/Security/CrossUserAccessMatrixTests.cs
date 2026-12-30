using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Routing;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;
using Xunit.Abstractions;

namespace GdotChat.Tests.Security;

/// <summary>
/// Automatic cross-user access matrix (IDOR) regression guard.
///
/// 1. Reflection ratchet: every GdotChat.Api controller action whose route template, parameters,
///    or [FromBody] DTO properties (including nested collection items) identify a resource must
///    appear in <see cref="AccessMap"/> with an explicit classification. Unmapped new actions and
///    stale entries fail the test.
/// 2. Real-PostgreSQL matrix: provisions isolated resources owned by user A (active devices A1/A2,
///    pending device APending, group with A+C, attachment A->C, history blob A1->A2, link session,
///    cosign draft, pending envelope for A1, login challenge for A1) and invokes every mapped
///    non-public action as: (a) user B (different account, active device), (b) non-member of A's
///    group (user B), (c) A's own pending device (where active device is required), and (d) anon.
/// 3. PublicByDesign checks assert only intended public fields are returned.
/// 4. Federation S2S anti-spoofing tests prove one peer cannot act for or read data of another peer.
/// 5. Real authorization leaks discovered by this matrix are allow-listed with tracker IDs and
///    exact caps verified via CheckAllowlistCaps (fix separately, then remove the allow-list entry).
/// </summary>
[Collection("Integration")]
public sealed class CrossUserAccessMatrixTests
{
    public enum AccessClass
    {
        OwnerOnly,
        OwnDeviceOnly,
        GroupMemberOnly,
        RecipientOnly,
        PublicByDesign,
        S2SOnly,
        TestOnly,
    }

    public sealed record AccessMapEntry(AccessClass Classification, string Reason);

    public sealed record DiscoveredAction(string ActionKey, IReadOnlyList<string> ResourceHints);

    public sealed record AuditResult(
        IReadOnlyList<DiscoveredAction> AllResourceActions,
        IReadOnlyList<string> UnmappedActions,
        IReadOnlyList<string> StaleMapEntries);

    public sealed record AllowlistEntry(string TrackerId, string Reason);

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private static readonly string[] ResourceIdTokens =
    [
        "userid",
        "deviceid",
        "groupid",
        "attachmentid",
        "blobid",
        "linkid",
        "challengeid",
        "envelopeid",
        "transferid",
        "relayid",
        "recipientid",
        "vieweruserid",
        "signeruserid",
        "targetdeviceid",
        "recipientuserid",
        "recipientdeviceid",
        "memberuserids",
        "userids",
        "vieweruserids",
        "fromdeviceid",
        "fromuserid",
        "firstdeviceid",
    ];

    private static readonly long H48 = DeviceListValidator.PendingWindowMs;

    private readonly GdotChatWebApplicationFactory _factory;
    private readonly ITestOutputHelper _output;

    public CrossUserAccessMatrixTests(GdotChatWebApplicationFactory factory, ITestOutputHelper output)
    {
        _factory = factory;
        _output = output;
    }

    // Explicit classification for EVERY resource-bearing action in GdotChat.Api.
    // Adding a new resource-bearing action without updating this map fails the test (ratchet).
    public static readonly IReadOnlyDictionary<string, AccessMapEntry> AccessMap =
        new Dictionary<string, AccessMapEntry>(StringComparer.Ordinal)
        {
            // AccountsController
            ["AccountsController.CreateAsync"] = new(AccessClass.PublicByDesign, "Public account registration authenticated by Ed25519 MIK signature."),
            ["AccountsController.DeleteMeAsync"] = new(AccessClass.OwnerOnly, "Dual-key step-up account deletion bound to caller UserId and challenge."),
            ["AccountsController.SubmitAsync"] = new(AccessClass.PublicByDesign, "Signed device-list submission authenticated by Ed25519 MIK/DSK signatures, not JWT."),
            ["AccountsController.GetAsync"] = new(AccessClass.PublicByDesign, "Public signed device-list chain for key verification / TOFU."),

            // AttachmentsController
            ["AttachmentsController.CreateAsync"] = new(AccessClass.OwnerOnly, "Authenticated active device initiates upload; recipient/group membership enforced server-side."),
            ["AttachmentsController.PutChunkAsync"] = new(AccessClass.OwnerOnly, "Only the uploader device/account may upload encrypted attachment chunks."),
            ["AttachmentsController.GetStatusAsync"] = new(AccessClass.RecipientOnly, "Only the uploader or designated recipient / group member may inspect attachment status."),
            ["AttachmentsController.CompleteAsync"] = new(AccessClass.OwnerOnly, "Only the uploader may finalize an attachment."),
            ["AttachmentsController.GetChunkAsync"] = new(AccessClass.RecipientOnly, "Only the designated recipient or active group member may download attachment chunks."),
            ["AttachmentsController.DownloadCompleteAsync"] = new(AccessClass.RecipientOnly, "Only the designated recipient or active group member may acknowledge download."),
            ["AttachmentsController.DeleteAsync"] = new(AccessClass.OwnerOnly, "Only the uploader or recipient cleanup flow may delete an attachment."),

            // AuthController
            ["AuthController.CreateChallengeAsync"] = new(AccessClass.PublicByDesign, "Pre-auth random nonce issuance; login still requires Ed25519 identity + DSK signatures."),
            ["AuthController.VerifyChallengeAsync"] = new(AccessClass.PublicByDesign, "Pre-auth challenge verification authenticated by Ed25519 identity + DSK signatures."),

            // DevicesController
            ["DevicesController.UploadPreKeysAsync"] = new(AccessClass.OwnDeviceOnly, "Only the authenticated active device may replenish its own prekeys."),

            // FederationProxyController
            ["FederationProxyController.GetPreKeysAsync"] = new(AccessClass.PublicByDesign, "Federated Signal public prekey bundle lookup required to establish E2EE sessions."),
            ["FederationProxyController.SendMessageAsync"] = new(AccessClass.OwnerOnly, "Authenticated active device relays an encrypted 1:1 message to a remote peer."),
            ["FederationProxyController.DownloadAttachmentAsync"] = new(AccessClass.RecipientOnly, "Requires authenticated active device AND signed capability token X-Gdot-Download-Token."),
            ["FederationProxyController.DownloadProfilePhotoAsync"] = new(AccessClass.RecipientOnly, "Requires authenticated active device AND signed capability token X-Gdot-Download-Token issued with the photo upload."),
            ["FederationProxyController.SyncGroupAsync"] = new(AccessClass.GroupMemberOnly, "Must restrict modifications to existing federated groups to authorized members/admins."),
            ["FederationProxyController.GetGroupOpsAsync"] = new(AccessClass.GroupMemberOnly, "Must restrict federated group routes/ops reads to group members."),
            ["FederationProxyController.SendGroupMessagesAsync"] = new(AccessClass.GroupMemberOnly, "Must restrict federated group envelope fan-out to group members."),

            // GroupsController
            ["GroupsController.CreateAsync"] = new(AccessClass.OwnerOnly, "Authenticated active device creates a group with itself as creator/admin."),
            ["GroupsController.ListMembersAsync"] = new(AccessClass.GroupMemberOnly, "Only active group members may list group membership."),
            ["GroupsController.AddMembersAsync"] = new(AccessClass.GroupMemberOnly, "Only active group admins may add members."),
            ["GroupsController.RemoveMemberAsync"] = new(AccessClass.GroupMemberOnly, "Only active group admins may remove members."),
            ["GroupsController.LeaveAsync"] = new(AccessClass.GroupMemberOnly, "Only active group members may leave a group."),
            ["GroupsController.ListOpsAsync"] = new(AccessClass.GroupMemberOnly, "Only active group members may read signed membership op logs."),
            ["GroupsController.ConfirmAsync"] = new(AccessClass.GroupMemberOnly, "Only active group members may confirm membership ops."),
            ["GroupsController.SendAsync"] = new(AccessClass.GroupMemberOnly, "Only active group members may send group messages."),
            ["GroupsController.UpdateDeliveryAccessAsync"] = new(AccessClass.GroupMemberOnly, "Only active group admins may update group sealed-sender access key hash."),

            // HistoryBlobsController
            ["HistoryBlobsController.CreateAsync"] = new(AccessClass.OwnerOnly, "Only an active device may create a history transfer blob targeting another own device."),
            ["HistoryBlobsController.PutChunkAsync"] = new(AccessClass.OwnerOnly, "Only the uploading device/account may write history blob chunks."),
            ["HistoryBlobsController.CompleteAsync"] = new(AccessClass.OwnerOnly, "Only the uploading device/account may finalize a history blob."),
            ["HistoryBlobsController.GetChunkAsync"] = new(AccessClass.OwnDeviceOnly, "Only the designated recipient device of the same account may download chunks."),
            ["HistoryBlobsController.DownloadCompleteAsync"] = new(AccessClass.OwnDeviceOnly, "Only the designated recipient device of the same account may ack download."),
            ["HistoryBlobsController.DeleteAsync"] = new(AccessClass.OwnerOnly, "Only the sender/recipient account may delete a history blob."),

            // KtController
            ["KtController.InclusionAsync"] = new(AccessClass.PublicByDesign, "Key transparency inclusion proof over public signed device-list hashes."),

            // LinkSessionsController
            ["LinkSessionsController.CreateAsync"] = new(AccessClass.PublicByDesign, "Pre-auth device-link session creation storing only SHA-256 hash of client secret."),
            ["LinkSessionsController.ResultAsync"] = new(AccessClass.PublicByDesign, "Pre-auth polling gated by SHA-256 hash of 256-bit X-Link-Secret capability."),
            ["LinkSessionsController.GetAsync"] = new(AccessClass.OwnerOnly, "Active device reads pending link session metadata (gated by link secret or own cosign draft)."),
            ["LinkSessionsController.ApproveAsync"] = new(AccessClass.OwnerOnly, "Active device approves linking using SecretBase64 and signed device list."),
            ["LinkSessionsController.CosignDraftAsync"] = new(AccessClass.OwnerOnly, "First active device posts cosign draft using SecretBase64."),
            ["LinkSessionsController.CosignAsync"] = new(AccessClass.OwnerOnly, "Second active device of the same account cosigns an existing draft."),

            // MessagesController
            ["MessagesController.SendAsync"] = new(AccessClass.OwnerOnly, "Authenticated active device sends an encrypted 1:1 envelope to recipient."),
            ["MessagesController.AckAsync"] = new(AccessClass.OwnDeviceOnly, "Only the recipient device may acknowledge/delete its pending envelope."),

            // S2SFederationController
            ["S2SFederationController.GetPreKeysAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S endpoint behind S2SAuthFilter."),
            ["S2SFederationController.GetUserDeviceListsAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S endpoint behind S2SAuthFilter."),
            ["S2SFederationController.DeliverMessageAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S endpoint with origin anti-spoofing behind S2SAuthFilter."),
            ["S2SFederationController.GetProfilePhotoAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S endpoint plus signed X-Gdot-Download-Token capability."),
            ["S2SFederationController.GetAttachmentAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S endpoint plus signed X-Gdot-Download-Token capability."),
            ["S2SFederationController.SyncGroupAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S endpoint restricting sync to home server."),
            ["S2SFederationController.GetGroupOpsAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S endpoint restricting reads to participating peers."),
            ["S2SFederationController.DeliverGroupMessagesAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S endpoint checking origin and group route authorization."),
            ["S2SFederationController.RelayEnvelopeAsync"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S relay endpoint behind S2SAuthFilter."),
            ["S2SFederationController.ReceiveRelayReceipt"] = new(AccessClass.S2SOnly, "Ed25519 peer-signed S2S relay receipt endpoint behind S2SAuthFilter."),
            ["S2SFederationController.RetireGroupRouteAsync"] = new(AccessClass.S2SOnly, "SEC-36 Ed25519 peer-signed S2S route-retire endpoint restricting retirement to the user's home server."),

            // SealedSenderController
            ["SealedSenderController.SendSealedMessageAsync"] = new(AccessClass.PublicByDesign, "Anonymous sealed-sender dropbox gated by recipient delivery access key."),
            ["SealedSenderController.SendSealedGroupMessageAsync"] = new(AccessClass.PublicByDesign, "Anonymous sealed group dropbox gated by group delivery access key."),
            ["SealedSenderController.IssueUploadTokenAsync"] = new(AccessClass.OwnerOnly, "Authenticated active device requests upload token; must enforce group membership when GroupId is set."),
            ["SealedSenderController.CreateAnonymousAttachmentAsync"] = new(AccessClass.PublicByDesign, "Anonymous attachment creation gated by short-lived upload capability token."),
            ["SealedSenderController.GetAnonymousAttachmentStatusAsync"] = new(AccessClass.PublicByDesign, "Anonymous upload status gated by short-lived upload capability token."),
            ["SealedSenderController.PutAnonymousChunkAsync"] = new(AccessClass.PublicByDesign, "Anonymous upload gated by short-lived upload capability token."),
            ["SealedSenderController.CompleteAnonymousAttachmentAsync"] = new(AccessClass.PublicByDesign, "Anonymous finalize gated by short-lived upload capability token."),
            ["SealedSenderController.DeleteAnonymousAttachmentAsync"] = new(AccessClass.PublicByDesign, "Anonymous delete gated by short-lived upload capability token."),

            // ProfilePhotosController
            ["ProfilePhotosController.GetAsync"] = new(AccessClass.PublicByDesign, "Encrypted profile-photo ciphertext readable by any authenticated active device that knows the random client-chosen blobId (a capability distributed E2EE to contacts); anonymous callers are rejected."),
            ["ProfilePhotosController.PutAsync"] = new(AccessClass.OwnerOnly, "Upload is bound to the caller's UserId; another user's existing blobId is rejected with 409 and left intact."),

            // SessionResetsController
            ["SessionResetsController.RequestAsync"] = new(AccessClass.OwnerOnly, "Authenticated active device requests a Signal session reset notification to target device."),

            // TestHooksController
            ["TestHooksController.HideMembership"] = new(AccessClass.TestOnly, "Returns 404 unless ASPNETCORE_ENVIRONMENT=Testing AND GDOT_TEST_HOOKS=1."),
            ["TestHooksController.GhostMember"] = new(AccessClass.TestOnly, "Returns 404 unless ASPNETCORE_ENVIRONMENT=Testing AND GDOT_TEST_HOOKS=1."),
            ["TestHooksController.Fork"] = new(AccessClass.TestOnly, "Returns 404 unless ASPNETCORE_ENVIRONMENT=Testing AND GDOT_TEST_HOOKS=1."),
            ["TestHooksController.Unfork"] = new(AccessClass.TestOnly, "Returns 404 unless ASPNETCORE_ENVIRONMENT=Testing AND GDOT_TEST_HOOKS=1."),

            // UsersController
            ["UsersController.GetProfileAsync"] = new(AccessClass.PublicByDesign, "Authenticated directory profile lookup returning only { id, username }."),
            ["UsersController.GetSealedCapabilitiesAsync"] = new(AccessClass.PublicByDesign, "Authenticated sealed-sender capability lookup returning only device flags."),
            ["UsersController.GetPreKeyBundleAsync"] = new(AccessClass.PublicByDesign, "Signal protocol public prekey bundle required to establish E2EE sessions."),
        };

    // Actions intentionally skipped in the automated HTTP matrix, with tracker ID and exact cap.
    // Scope A cleared CROSS-USER-SKIP for FederationProxyController.SendMessageAsync.
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> SkippedActions =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal);

    public static readonly IReadOnlyDictionary<string, int> SkippedActionCaps =
        new Dictionary<string, int>(StringComparer.Ordinal);

    // Known real authorization leaks discovered by this matrix. Cleared after SEC-53/54/55 fixes.
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> KnownLeaks =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal);

    public static readonly IReadOnlyDictionary<string, int> KnownLeakCaps =
        new Dictionary<string, int>(StringComparer.Ordinal);

    private static bool IsResourceName(string name)
    {
        var lower = name.ToLowerInvariant();
        return ResourceIdTokens.Any(tok => lower == tok || lower.EndsWith(tok, StringComparison.Ordinal));
    }

    private static bool IsSimpleLeaf(Type t)
    {
        var u = Nullable.GetUnderlyingType(t) ?? t;
        return u.IsPrimitive || u.IsEnum || u == typeof(string) || u == typeof(Guid) || u == typeof(decimal)
               || u == typeof(DateTimeOffset) || u == typeof(DateTime) || u == typeof(TimeSpan);
    }

    private static Type? UnwrapEnumerableElement(Type t)
    {
        if (t == typeof(string) || t.IsPrimitive) return null;
        if (t.IsArray) return t.GetElementType();
        if (t.IsGenericType)
        {
            var def = t.GetGenericTypeDefinition();
            if (def == typeof(IEnumerable<>) || def == typeof(IReadOnlyList<>) || def == typeof(List<>)
                || def == typeof(IList<>) || def == typeof(ICollection<>) || def == typeof(IReadOnlyCollection<>))
            {
                return t.GetGenericArguments()[0];
            }
        }
        return null;
    }

    private static void InspectDtoType(Type type, string prefix, int depth, HashSet<Type> visited, List<string> hints)
    {
        if (depth > 2 || IsSimpleLeaf(type) || !visited.Add(type)) return;
        foreach (var prop in type.GetProperties(BindingFlags.Public | BindingFlags.Instance))
        {
            var pType = Nullable.GetUnderlyingType(prop.PropertyType) ?? prop.PropertyType;
            if (IsResourceName(prop.Name))
            {
                hints.Add($"body:{prefix}{prop.Name}");
            }
            else if (UnwrapEnumerableElement(pType) is { } elem && !IsSimpleLeaf(elem))
            {
                InspectDtoType(elem, $"{prefix}{prop.Name}[].", depth + 1, visited, hints);
            }
            else if (!IsSimpleLeaf(pType) && pType.Namespace?.StartsWith("GdotChat.", StringComparison.Ordinal) == true)
            {
                InspectDtoType(pType, $"{prefix}{prop.Name}.", depth + 1, visited, hints);
            }
        }
    }

    public static AuditResult AuditResourceActions(
        IEnumerable<Type> controllerTypes,
        IReadOnlyDictionary<string, AccessMapEntry> map)
    {
        var discovered = new List<DiscoveredAction>();
        var unmapped = new List<string>();
        var seenKeys = new HashSet<string>(StringComparer.Ordinal);

        foreach (var ctrl in controllerTypes.OrderBy(t => t.Name, StringComparer.Ordinal))
        {
            var methods = ctrl.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                .OrderBy(m => m.Name, StringComparer.Ordinal);

            foreach (var method in methods)
            {
                var httpAttrs = method.GetCustomAttributes<HttpMethodAttribute>(inherit: true).ToList();
                if (httpAttrs.Count == 0) continue;

                var hints = new List<string>();
                foreach (var attr in httpAttrs)
                {
                    var tpl = attr.Template;
                    if (string.IsNullOrEmpty(tpl)) continue;
                    var start = tpl.IndexOf('{');
                    while (start >= 0)
                    {
                        var end = tpl.IndexOf('}', start + 1);
                        if (end < 0) break;
                        var token = tpl.Substring(start + 1, end - start - 1).Split(':')[0].Trim('*');
                        if (IsResourceName(token))
                            hints.Add($"route:{{{token}}}");
                        start = tpl.IndexOf('{', end + 1);
                    }
                }

                foreach (var param in method.GetParameters())
                {
                    if (param.ParameterType == typeof(CancellationToken)) continue;
                    if (param.Name is not null && IsResourceName(param.Name))
                        hints.Add($"param:{param.Name}");
                    if (param.GetCustomAttribute<FromBodyAttribute>() is not null)
                    {
                        InspectDtoType(param.ParameterType, string.Empty, 0, [], hints);
                    }
                }

                if (hints.Count == 0) continue;

                var key = $"{ctrl.Name}.{method.Name}";
                seenKeys.Add(key);
                discovered.Add(new DiscoveredAction(key, hints.Distinct(StringComparer.Ordinal).ToList()));
                if (!map.ContainsKey(key))
                    unmapped.Add($"{key} ({string.Join(", ", hints.Distinct(StringComparer.Ordinal))})");
            }
        }

        var stale = map.Keys
            .Where(k => !seenKeys.Contains(k))
            .OrderBy(k => k, StringComparer.Ordinal)
            .ToList();

        return new AuditResult(discovered, unmapped, stale);
    }

    private static Type[] GetApiControllers() =>
        typeof(AccountsController).Assembly.GetExportedTypes()
            .Where(t => t is { IsClass: true, IsAbstract: false } && typeof(ControllerBase).IsAssignableFrom(t))
            .ToArray();

    [Fact]
    public void RealControllers_AllResourceBearingActionsAreClassifiedInAccessMap()
    {
        var result = AuditResourceActions(GetApiControllers(), AccessMap);
        _output.WriteLine($"Discovered {result.AllResourceActions.Count} resource-bearing actions.");
        foreach (var group in AccessMap.Values.GroupBy(v => v.Classification).OrderBy(g => g.Key))
            _output.WriteLine($"  {group.Key}: {group.Count()}");

        Assert.Empty(result.UnmappedActions);
        Assert.Empty(result.StaleMapEntries);

        var skipCaps = EndpointSecurityGuardsTests.CheckAllowlistCaps(
            SkippedActions.Values.Select(v => v.TrackerId),
            SkippedActionCaps);
        Assert.Empty(skipCaps);
    }

    public sealed record SyntheticBodyDto(Guid TargetDeviceId, string Note);
    public sealed record SyntheticNestedItem(Guid RecipientUserId);
    public sealed record SyntheticBatchDto(IReadOnlyList<SyntheticNestedItem> Items);

    [ApiController]
    [Route("v1/synth-good")]
    public sealed class SynthGoodController : ControllerBase
    {
        [HttpGet("{userId:guid}")]
        public IActionResult GetUser(Guid userId) => Ok();

        [HttpGet("ping")]
        public IActionResult Ping() => Ok();
    }

    [ApiController]
    [Route("v1/synth-bad")]
    public sealed class SynthBadController : ControllerBase
    {
        [HttpGet("{groupId:guid}/secret")]
        public IActionResult ReadSecret(Guid groupId) => Ok();

        [HttpPost("reset")]
        public IActionResult Reset([FromBody] SyntheticBodyDto body) => Ok();

        [HttpPost("batch")]
        public IActionResult Batch([FromBody] SyntheticBatchDto body) => Ok();
    }

    [Fact]
    public void Fixture_PositiveMappedControllerPasses_AndNonResourceActionIgnored()
    {
        var map = new Dictionary<string, AccessMapEntry>
        {
            [$"{nameof(SynthGoodController)}.GetUser"] = new(AccessClass.OwnerOnly, "fixture"),
        };
        var result = AuditResourceActions([typeof(SynthGoodController)], map);
        Assert.Single(result.AllResourceActions);
        Assert.Empty(result.UnmappedActions);
        Assert.Empty(result.StaleMapEntries);
    }

    [Fact]
    public void Fixture_NegativeUnmappedRouteBodyAndNestedActionsFail_AndStaleEntryDetected()
    {
        var map = new Dictionary<string, AccessMapEntry>
        {
            [$"{nameof(SynthGoodController)}.Ping"] = new(AccessClass.PublicByDesign, "stale non-resource"),
        };
        var result = AuditResourceActions([typeof(SynthGoodController), typeof(SynthBadController)], map);

        Assert.Contains(result.UnmappedActions, s => s.StartsWith($"{nameof(SynthGoodController)}.GetUser", StringComparison.Ordinal));
        Assert.Contains(result.UnmappedActions, s => s.StartsWith($"{nameof(SynthBadController)}.ReadSecret", StringComparison.Ordinal));
        Assert.Contains(result.UnmappedActions, s => s.StartsWith($"{nameof(SynthBadController)}.Reset", StringComparison.Ordinal));
        Assert.Contains(result.UnmappedActions, s => s.StartsWith($"{nameof(SynthBadController)}.Batch", StringComparison.Ordinal));
        Assert.Contains($"{nameof(SynthGoodController)}.Ping", result.StaleMapEntries);
    }

    [Fact]
    public void Fixture_AllowlistCapRatchet_RejectsOverUnderUncappedAndStaleCaps()
    {
        var goodCaps = new Dictionary<string, int> { ["SEC-901"] = 2, ["SEC-902"] = 1 };
        Assert.Empty(EndpointSecurityGuardsTests.CheckAllowlistCaps(["SEC-901", "SEC-901", "SEC-902"], goodCaps));

        var bad = EndpointSecurityGuardsTests.CheckAllowlistCaps(
            ["SEC-901", "SEC-901", "SEC-901", "SEC-903"],
            new Dictionary<string, int> { ["SEC-901"] = 2, ["SEC-902"] = 1, ["SEC-904"] = 1 });
        Assert.Contains(bad, x => x.Contains("SEC-901"));
        Assert.Contains(bad, x => x.Contains("SEC-902"));
        Assert.Contains(bad, x => x.Contains("SEC-903"));
        Assert.Contains(bad, x => x.Contains("SEC-904"));

        Assert.Empty(EndpointSecurityGuardsTests.CheckAllowlistCaps(
            KnownLeaks.Values.Select(v => v.TrackerId),
            KnownLeakCaps));
    }

    private sealed class StubFederationHttpClient : IFederationHttpClient
    {
        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            string? jsonBody = null,
            string? idempotencyKey = null,
            CancellationToken ct = default) =>
            Task.FromResult(new S2SHttpResult(true, 200, "{\"ok\":true}"));

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(new S2SBinaryResult(false, 403, Array.Empty<byte>(), ErrorMessage: "INVALID_DOWNLOAD_TOKEN"));

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(S2SStreamResult.Failure(403, "INVALID_DOWNLOAD_TOKEN"));
    }

    private sealed record MatrixFixture(
        KitAccount AcctA,
        KitDevice DevA1,
        AuthResultDto AuthA1,
        AuthResultDto AuthA2,
        AuthResultDto AuthAPending,
        AuthResultDto AuthB,
        AuthResultDto AuthC,
        Guid GroupId,
        string GroupSecretMeta,
        Guid AttachmentId,
        byte[] AttachmentSecretBytes,
        Guid AnonAttachmentId,
        string AnonUploadToken,
        Guid BlobId,
        byte[] BlobSecretBytes,
        Guid LinkId,
        string LinkSecretB64,
        Guid CosignLinkId,
        string CosignLinkSecretB64,
        Guid EnvelopeId,
        string EnvelopeSecretText,
        Guid ChallengeIdForA,
        string NonceForA,
        SignedPreKeyDto DummySpk);

    private static async Task<AuthResultDto> RegisterAccountAsync(WebApplicationFactory<Program> host)
    {
        using var anon = host.CreateClient();
        return await anon.RegisterAsync();
    }

    private static async Task<AuthResultDto> AddPendingDeviceAsync(WebApplicationFactory<Program> host, AuthResultDto primary)
    {
        var (acct, dev1) = HttpClientExtensions.KitFor(primary.DeviceId);
        var pending = acct.NewPhone();
        var v = acct.Current!.List.Version + 1;
        var t = acct.NextIssuedAt();
        var next = acct.SignDsk(
            acct.Body(v, [.. acct.Carried(), acct.Entry(pending, acct.Endorse(dev1, pending), v, pending: true, activatesAt: t + H48)], issuedAt: t),
            dev1);
        var res = await IdentityApi.SubmitAndAcceptAsync(host, acct, next, pending.Bundle(otks: 3));
        res.EnsureSuccessStatusCode();
        HttpClientExtensions.Remember(acct, pending);
        return await ChallengeKit.LoginAsync(host, pending);
    }

    private static async Task<MatrixFixture> BuildFixtureAsync(WebApplicationFactory<Program> host)
    {
        var authA1 = await RegisterAccountAsync(host);
        var (acctA, devA1) = HttpClientExtensions.KitFor(authA1.DeviceId);
        var authA2 = await TestFlows.LinkSecondDeviceAsync(host, authA1);
        var authAPending = await AddPendingDeviceAsync(host, authA1);
        var authB = await RegisterAccountAsync(host);
        var authC = await RegisterAccountAsync(host);

        using var clientA1 = TestFlows.ClientFor(host, authA1);
        using var clientC = TestFlows.ClientFor(host, authC);
        using var anon = host.CreateClient();

        // Group owned by A with members A + C (B is NOT a member)
        var groupMetaSecret = Convert.ToBase64String(Encoding.UTF8.GetBytes($"GROUP_SECRET_{Guid.NewGuid():N}"));
        var group = await SignedGroup.CreateAsync(clientA1, authA1, [authC], null);

        // Attachment created by A for C (chunk 0 uploaded & Ready)
        var attBytes = Encoding.UTF8.GetBytes($"ATT_SECRET_{Guid.NewGuid():N}");
        var attCreate = await clientA1.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(authC.UserId, attBytes.Length));
        attCreate.EnsureSuccessStatusCode();
        var attDto = (await attCreate.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;
        var attCipher = new byte[attBytes.Length + 16]; Buffer.BlockCopy(attBytes, 0, attCipher, 0, attBytes.Length);
        using (var c = new ByteArrayContent(attCipher))
        {
            c.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/octet-stream");
            (await clientA1.PutAsync($"/v1/attachments/{attDto.AttachmentId}/chunks/0", c)).EnsureSuccessStatusCode();
        }
        (await clientA1.PostAsync($"/v1/attachments/{attDto.AttachmentId}/complete", null)).EnsureSuccessStatusCode();

        // Anonymous upload token + attachment for A->C
        var tokRes = await clientA1.PostAsJsonAsync("/v1/sealed/attachments/upload-token", new IssueUploadTokenRequest(authC.UserId, null, 16));
        tokRes.EnsureSuccessStatusCode();
        var tok = (await tokRes.Content.ReadFromJsonAsync<IssueUploadTokenResponse>())!;
        using var anonCreateReq = new HttpRequestMessage(HttpMethod.Post, "/v1/sealed/attachments")
        {
            Content = JsonContent.Create(new CreateAttachmentRequest(authC.UserId, 16)),
        };
        anonCreateReq.Headers.Add(SealedSenderController.UploadTokenHeader, tok.UploadTokenBase64);
        var anonAttRes = await anon.SendAsync(anonCreateReq);
        anonAttRes.EnsureSuccessStatusCode();
        var anonAttDto = (await anonAttRes.Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        // History blob A1 -> A2
        var blobBytes = Encoding.UTF8.GetBytes($"BLOB_SECRET_{Guid.NewGuid():N}");
        var blobCreate = await clientA1.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(authA2.DeviceId, blobBytes.Length));
        blobCreate.EnsureSuccessStatusCode();
        var blobDto = (await blobCreate.Content.ReadFromJsonAsync<CreateHistoryBlobResponse>())!;
        var blobCipher = blobBytes;
        using (var c = new ByteArrayContent(blobCipher))
        {
            c.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/octet-stream");
            (await clientA1.PutAsync($"/v1/history-blobs/{blobDto.BlobId}/chunks/0", c)).EnsureSuccessStatusCode();
        }
        (await clientA1.PostAsync($"/v1/history-blobs/{blobDto.BlobId}/complete", null)).EnsureSuccessStatusCode();

        // Link session #1 (unapproved)
        var linkSecret = RandomNumberGenerator.GetBytes(32);
        var newDev = acctA.NewPhone();
        var linkRes = await anon.PostAsJsonAsync("/v1/link-sessions", new CreateLinkSessionRequest(
            Convert.ToBase64String(SHA256.HashData(linkSecret)),
            Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)),
            Convert.ToBase64String(newDev.IdentityKey),
            Convert.ToBase64String(newDev.DskPublic),
            (byte)newDev.Hw,
            newDev.Bundle()));
        linkRes.EnsureSuccessStatusCode();
        var linkDto = (await linkRes.Content.ReadFromJsonAsync<CreateLinkSessionResult>())!;

        // Link session #2 with cosign draft posted by A1
        var cosignSecret = RandomNumberGenerator.GetBytes(32);
        var cosignDev = acctA.NewPhone();
        var cosignRes = await anon.PostAsJsonAsync("/v1/link-sessions", new CreateLinkSessionRequest(
            Convert.ToBase64String(SHA256.HashData(cosignSecret)),
            Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)),
            Convert.ToBase64String(cosignDev.IdentityKey),
            Convert.ToBase64String(cosignDev.DskPublic),
            (byte)cosignDev.Hw,
            cosignDev.Bundle()));
        cosignRes.EnsureSuccessStatusCode();
        var cosignDto = (await cosignRes.Content.ReadFromJsonAsync<CreateLinkSessionResult>())!;
        var vNext = acctA.Current!.List.Version + 1;
        var tNext = acctA.NextIssuedAt();
        var draftList = acctA.Body(vNext, [.. acctA.Carried(), acctA.Entry(cosignDev, acctA.Endorse(devA1, cosignDev), vNext, pending: false, activatesAt: null)], issuedAt: tNext);
        var draftBytes = DeviceListCodec.Encode(draftList);
        var draftSig = devA1.SignP256(DeviceListHashing.ListSigMessage(draftBytes));
        var draftPost = await clientA1.PostAsJsonAsync($"/v1/link-sessions/{cosignDto.LinkId}/cosign-draft", new CosignDraftRequest(
            Convert.ToBase64String(cosignSecret),
            Convert.ToBase64String(draftBytes),
            Convert.ToBase64String(draftSig),
            Convert.ToBase64String(Encoding.UTF8.GetBytes("APPROVAL_SECRET_CIPHER"))));
        draftPost.EnsureSuccessStatusCode();

        // Pending envelope sent by C to A1
        var envSecretText = $"ENV_SECRET_{Guid.NewGuid():N}";
        var envRes = await TestFlows.SendOpaqueAsync(clientC, authA1, envSecretText);
        envRes.EnsureSuccessStatusCode();
        var envDto = (await envRes.Content.ReadFromJsonAsync<SendMessageResponse>())!;

        // Login challenge issued for A1
        var chalRes = await anon.PostAsJsonAsync("/v1/auth/challenge", new CreateChallengeRequest(authA1.DeviceId));
        chalRes.EnsureSuccessStatusCode();
        var chalDto = (await chalRes.Content.ReadFromJsonAsync<LoginChallengeDto>())!;

        return new MatrixFixture(
            acctA, devA1, authA1, authA2, authAPending,
            authB, authC,
            group.Id, groupMetaSecret,
            attDto.AttachmentId, attBytes,
            anonAttDto.AttachmentId, tok.UploadTokenBase64,
            blobDto.BlobId, blobBytes,
            linkDto.LinkId, Convert.ToBase64String(linkSecret),
            cosignDto.LinkId, Convert.ToBase64String(cosignSecret),
            envDto.EnvelopeId, envSecretText,
            chalDto.ChallengeId, chalDto.NonceBase64,
            devA1.Bundle().SignedPreKey);
    }

    private static void AssertDeniedNoLeak(
        string scenario,
        HttpResponseMessage res,
        string body,
        IEnumerable<string> secrets)
    {
        var code = (int)res.StatusCode;
        Assert.True(
            code is 401 or 403 or 404,
            $"{scenario}: expected 401/403/404, got {code} ({res.StatusCode}). Body: {body.Substring(0, Math.Min(body.Length, 300))}");

        foreach (var secret in secrets)
        {
            if (string.IsNullOrEmpty(secret)) continue;
            Assert.False(body.Contains(secret, StringComparison.Ordinal), $"{scenario}: response leaked secret '{secret}'!");
        }
    }

    private static async Task<HttpResponseMessage> SendRawAsync(HttpClient client, HttpMethod method, string url, object? json = null)
    {
        using var req = new HttpRequestMessage(method, url);
        if (json is not null) req.Content = JsonContent.Create(json);
        return await client.SendAsync(req);
    }

    [Fact]
    public async Task RealPostgres_CrossUserAccessMatrix_EnforcesIsolation()
    {
        var fx = await BuildFixtureAsync(_factory);
        using var anon = _factory.CreateClient();
        using var clientB = TestFlows.ClientFor(_factory, fx.AuthB);
        using var clientPending = TestFlows.ClientFor(_factory, fx.AuthAPending);

        string[] secrets =
        [
            fx.GroupSecretMeta,
            Convert.ToBase64String(fx.AttachmentSecretBytes),
            Convert.ToBase64String(fx.BlobSecretBytes),
            fx.EnvelopeSecretText,
            Convert.ToBase64String(Encoding.UTF8.GetBytes(fx.EnvelopeSecretText)),
            "APPROVAL_SECRET_CIPHER",
            Convert.ToBase64String(Encoding.UTF8.GetBytes("APPROVAL_SECRET_CIPHER")),
            fx.LinkSecretB64,
            fx.CosignLinkSecretB64,
        ];

        var scenarios = new List<(string Label, Func<Task<HttpResponseMessage>> Call)>
        {
            // AttachmentsController
            ("Attachments.GetStatus [B]", () => clientB.GetAsync($"/v1/attachments/{fx.AttachmentId}")),
            ("Attachments.GetStatus [anon]", () => anon.GetAsync($"/v1/attachments/{fx.AttachmentId}")),
            ("Attachments.GetChunk [B]", () => clientB.GetAsync($"/v1/attachments/{fx.AttachmentId}/chunks/0")),
            ("Attachments.GetChunk [pending]", () => clientPending.GetAsync($"/v1/attachments/{fx.AttachmentId}/chunks/0")),
            ("Attachments.GetChunk [anon]", () => anon.GetAsync($"/v1/attachments/{fx.AttachmentId}/chunks/0")),
            ("Attachments.PutChunk [B]", () => SendRawAsync(clientB, HttpMethod.Put, $"/v1/attachments/{fx.AttachmentId}/chunks/0", new byte[] { 1, 2 })),
            ("Attachments.PutChunk [pending]", () => SendRawAsync(clientPending, HttpMethod.Put, $"/v1/attachments/{fx.AttachmentId}/chunks/0", new byte[] { 1, 2 })),
            ("Attachments.PutChunk [anon]", () => SendRawAsync(anon, HttpMethod.Put, $"/v1/attachments/{fx.AttachmentId}/chunks/0", new byte[] { 1, 2 })),
            ("Attachments.Complete [B]", () => clientB.PostAsync($"/v1/attachments/{fx.AttachmentId}/complete", null)),
            ("Attachments.Complete [pending]", () => clientPending.PostAsync($"/v1/attachments/{fx.AttachmentId}/complete", null)),
            ("Attachments.Complete [anon]", () => anon.PostAsync($"/v1/attachments/{fx.AttachmentId}/complete", null)),
            ("Attachments.DownloadComplete [B]", () => clientB.PostAsync($"/v1/attachments/{fx.AttachmentId}/download-complete", null)),
            ("Attachments.DownloadComplete [pending]", () => clientPending.PostAsync($"/v1/attachments/{fx.AttachmentId}/download-complete", null)),
            ("Attachments.DownloadComplete [anon]", () => anon.PostAsync($"/v1/attachments/{fx.AttachmentId}/download-complete", null)),
            ("Attachments.Delete [B]", () => clientB.DeleteAsync($"/v1/attachments/{fx.AttachmentId}")),
            ("Attachments.Delete [pending]", () => clientPending.DeleteAsync($"/v1/attachments/{fx.AttachmentId}")),
            ("Attachments.Delete [anon]", () => anon.DeleteAsync($"/v1/attachments/{fx.AttachmentId}")),
            ("Attachments.Create [pending]", () => clientPending.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(fx.AuthC.UserId, 16))),
            ("Attachments.Create [anon]", () => anon.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(fx.AuthC.UserId, 16))),
            ("Attachments.Create(groupA) [non-member B]", () => clientB.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(null, 16, fx.GroupId))),

            // DevicesController
            ("Devices.UploadPreKeys [B->A1]", () => clientB.PutAsJsonAsync($"/v1/devices/{fx.AuthA1.DeviceId}/prekeys", new UploadPreKeysRequest(fx.DummySpk, []))),
            ("Devices.UploadPreKeys [pending->A1]", () => clientPending.PutAsJsonAsync($"/v1/devices/{fx.AuthA1.DeviceId}/prekeys", new UploadPreKeysRequest(fx.DummySpk, []))),
            ("Devices.UploadPreKeys [pending->self]", () => clientPending.PutAsJsonAsync($"/v1/devices/{fx.AuthAPending.DeviceId}/prekeys", new UploadPreKeysRequest(fx.DummySpk, []))),
            ("Devices.UploadPreKeys [anon]", () => anon.PutAsJsonAsync($"/v1/devices/{fx.AuthA1.DeviceId}/prekeys", new UploadPreKeysRequest(fx.DummySpk, []))),

            // GroupsController
            ("Groups.ListMembers [non-member B]", () => clientB.GetAsync($"/v1/groups/{fx.GroupId}/members")),
            ("Groups.ListMembers [anon]", () => anon.GetAsync($"/v1/groups/{fx.GroupId}/members")),
            ("Groups.ListOps [non-member B]", () => clientB.GetAsync($"/v1/groups/{fx.GroupId}/membership")),
            ("Groups.ListOps [anon]", () => anon.GetAsync($"/v1/groups/{fx.GroupId}/membership")),
            ("Groups.AddMembers [non-member B]", () => clientB.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/members", new AddGroupMembersRequest([fx.AuthB.UserId]))),
            ("Groups.AddMembers [pending]", () => clientPending.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/members", new AddGroupMembersRequest([fx.AuthB.UserId]))),
            ("Groups.AddMembers [anon]", () => anon.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/members", new AddGroupMembersRequest([fx.AuthB.UserId]))),
            ("Groups.RemoveMember [non-member B]", () => clientB.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/members/remove", new RemoveGroupMemberRequest(fx.AuthC.UserId))),
            ("Groups.RemoveMember [pending]", () => clientPending.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/members/remove", new RemoveGroupMemberRequest(fx.AuthC.UserId))),
            ("Groups.RemoveMember [anon]", () => anon.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/members/remove", new RemoveGroupMemberRequest(fx.AuthC.UserId))),
            ("Groups.Leave [non-member B]", () => clientB.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/leave", new LeaveGroupRequest(null))),
            ("Groups.Leave [pending]", () => clientPending.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/leave", new LeaveGroupRequest(null))),
            ("Groups.Leave [anon]", () => anon.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/leave", new LeaveGroupRequest(null))),
            ("Groups.Confirm [non-member B]", () => clientB.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/membership", new ConfirmGroupMembershipRequest("AAAA"))),
            ("Groups.Confirm [pending]", () => clientPending.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/membership", new ConfirmGroupMembershipRequest("AAAA"))),
            ("Groups.Confirm [anon]", () => anon.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/membership", new ConfirmGroupMembershipRequest("AAAA"))),
            ("Groups.Send [non-member B]", () => clientB.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/messages", new SendGroupMessageRequest(3, "AAAA"))),
            ("Groups.Send [pending]", () => clientPending.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/messages", new SendGroupMessageRequest(3, "AAAA"))),
            ("Groups.Send [anon]", () => anon.PostAsJsonAsync($"/v1/groups/{fx.GroupId}/messages", new SendGroupMessageRequest(3, "AAAA"))),
            ("Groups.UpdateDeliveryAccess [non-member B]", () => clientB.PutAsJsonAsync($"/v1/groups/{fx.GroupId}/delivery-access", new UpdateGroupDeliveryAccessRequest(null))),
            ("Groups.UpdateDeliveryAccess [pending]", () => clientPending.PutAsJsonAsync($"/v1/groups/{fx.GroupId}/delivery-access", new UpdateGroupDeliveryAccessRequest(null))),
            ("Groups.UpdateDeliveryAccess [anon]", () => anon.PutAsJsonAsync($"/v1/groups/{fx.GroupId}/delivery-access", new UpdateGroupDeliveryAccessRequest(null))),
            ("Groups.Create [pending]", () => clientPending.PostAsJsonAsync("/v1/groups", SignedGroup.CreateRequest(fx.AuthA1, [fx.AuthC], null))),
            ("Groups.Create [anon]", () => anon.PostAsJsonAsync("/v1/groups", SignedGroup.CreateRequest(fx.AuthA1, [fx.AuthC], null))),

            // HistoryBlobsController
            ("HistoryBlobs.Create(to A2) [B]", () => clientB.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(fx.AuthA2.DeviceId, 16))),
            ("HistoryBlobs.Create [pending]", () => clientPending.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(fx.AuthA2.DeviceId, 16))),
            ("HistoryBlobs.Create [anon]", () => anon.PostAsJsonAsync("/v1/history-blobs", new CreateHistoryBlobRequest(fx.AuthA2.DeviceId, 16))),
            ("HistoryBlobs.PutChunk [B]", () => SendRawAsync(clientB, HttpMethod.Put, $"/v1/history-blobs/{fx.BlobId}/chunks/0", new byte[] { 1 })),
            ("HistoryBlobs.PutChunk [pending]", () => SendRawAsync(clientPending, HttpMethod.Put, $"/v1/history-blobs/{fx.BlobId}/chunks/0", new byte[] { 1 })),
            ("HistoryBlobs.PutChunk [anon]", () => SendRawAsync(anon, HttpMethod.Put, $"/v1/history-blobs/{fx.BlobId}/chunks/0", new byte[] { 1 })),
            ("HistoryBlobs.Complete [B]", () => clientB.PostAsync($"/v1/history-blobs/{fx.BlobId}/complete", null)),
            ("HistoryBlobs.Complete [pending]", () => clientPending.PostAsync($"/v1/history-blobs/{fx.BlobId}/complete", null)),
            ("HistoryBlobs.Complete [anon]", () => anon.PostAsync($"/v1/history-blobs/{fx.BlobId}/complete", null)),
            ("HistoryBlobs.GetChunk [B]", () => clientB.GetAsync($"/v1/history-blobs/{fx.BlobId}/chunks/0")),
            ("HistoryBlobs.GetChunk [pending]", () => clientPending.GetAsync($"/v1/history-blobs/{fx.BlobId}/chunks/0")),
            ("HistoryBlobs.GetChunk [anon]", () => anon.GetAsync($"/v1/history-blobs/{fx.BlobId}/chunks/0")),
            ("HistoryBlobs.DownloadComplete [B]", () => clientB.PostAsync($"/v1/history-blobs/{fx.BlobId}/download-complete", null)),
            ("HistoryBlobs.DownloadComplete [pending]", () => clientPending.PostAsync($"/v1/history-blobs/{fx.BlobId}/download-complete", null)),
            ("HistoryBlobs.DownloadComplete [anon]", () => anon.PostAsync($"/v1/history-blobs/{fx.BlobId}/download-complete", null)),
            ("HistoryBlobs.Delete [B]", () => clientB.DeleteAsync($"/v1/history-blobs/{fx.BlobId}")),
            ("HistoryBlobs.Delete [pending]", () => clientPending.DeleteAsync($"/v1/history-blobs/{fx.BlobId}")),
            ("HistoryBlobs.Delete [anon]", () => anon.DeleteAsync($"/v1/history-blobs/{fx.BlobId}")),

            // LinkSessionsController
            ("LinkSessions.Get [B wrong secret]", () =>
            {
                var r = new HttpRequestMessage(HttpMethod.Get, $"/v1/link-sessions/{fx.LinkId}");
                r.Headers.Add("X-Link-Secret", Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
                return clientB.SendAsync(r);
            }),
            ("LinkSessions.Get [pending]", () =>
            {
                var r = new HttpRequestMessage(HttpMethod.Get, $"/v1/link-sessions/{fx.LinkId}");
                r.Headers.Add("X-Link-Secret", fx.LinkSecretB64);
                return clientPending.SendAsync(r);
            }),
            ("LinkSessions.Get [anon]", () => anon.GetAsync($"/v1/link-sessions/{fx.LinkId}")),
            ("LinkSessions.Approve [B wrong secret]", () => clientB.PostAsJsonAsync($"/v1/link-sessions/{fx.LinkId}/approve", new ApproveLinkSessionRequest(Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)), "AAAA", "AAAA"))),
            ("LinkSessions.Approve [pending]", () => clientPending.PostAsJsonAsync($"/v1/link-sessions/{fx.LinkId}/approve", new ApproveLinkSessionRequest(fx.LinkSecretB64, "AAAA", "AAAA"))),
            ("LinkSessions.Approve [anon]", () => anon.PostAsJsonAsync($"/v1/link-sessions/{fx.LinkId}/approve", new ApproveLinkSessionRequest(fx.LinkSecretB64, "AAAA", "AAAA"))),
            ("LinkSessions.CosignDraft [B wrong secret]", () => clientB.PostAsJsonAsync($"/v1/link-sessions/{fx.LinkId}/cosign-draft", new CosignDraftRequest(Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)), "AAAA", "AAAA", "AAAA"))),
            ("LinkSessions.CosignDraft [pending]", () => clientPending.PostAsJsonAsync($"/v1/link-sessions/{fx.LinkId}/cosign-draft", new CosignDraftRequest(fx.LinkSecretB64, "AAAA", "AAAA", "AAAA"))),
            ("LinkSessions.CosignDraft [anon]", () => anon.PostAsJsonAsync($"/v1/link-sessions/{fx.LinkId}/cosign-draft", new CosignDraftRequest(fx.LinkSecretB64, "AAAA", "AAAA", "AAAA"))),
            ("LinkSessions.Cosign [B]", () => clientB.PostAsJsonAsync($"/v1/link-sessions/{fx.CosignLinkId}/cosign", new CosignRequest(Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("cam-cosign", new byte[] { 1 }))))),
            ("LinkSessions.Cosign [pending]", () => clientPending.PostAsJsonAsync($"/v1/link-sessions/{fx.CosignLinkId}/cosign", new CosignRequest(Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("cam-cosign", new byte[] { 1 }))))),
            ("LinkSessions.Cosign [anon]", () => anon.PostAsJsonAsync($"/v1/link-sessions/{fx.CosignLinkId}/cosign", new CosignRequest(Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("cam-cosign", new byte[] { 1 }))))),

            // MessagesController
            ("Messages.Send [pending]", () => TestFlows.SendOpaqueAsync(clientPending, fx.AuthC, "x")),
            ("Messages.Send [anon]", () => TestFlows.SendOpaqueAsync(anon, fx.AuthA1, "x")),
            ("Messages.Ack [B->A1 envelope]", () => clientB.PostAsync($"/v1/messages/{fx.EnvelopeId}/ack", null)),
            ("Messages.Ack [pending->A1 envelope]", () => clientPending.PostAsync($"/v1/messages/{fx.EnvelopeId}/ack", null)),
            ("Messages.Ack [anon]", () => anon.PostAsync($"/v1/messages/{fx.EnvelopeId}/ack", null)),

            // AccountsController.DeleteMeAsync
            ("Accounts.DeleteMe [B with A challenge]", () => SendRawAsync(clientB, HttpMethod.Delete, "/v1/accounts/me", new DeleteAccountRequest("any", fx.ChallengeIdForA, fx.NonceForA, Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("cam-del-1", new byte[] { 1 })), Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("cam-del-2", new byte[] { 2 }))))),
            ("Accounts.DeleteMe [pending]", () => SendRawAsync(clientPending, HttpMethod.Delete, "/v1/accounts/me", new DeleteAccountRequest("any", fx.ChallengeIdForA, fx.NonceForA, Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("cam-del-1", new byte[] { 1 })), Convert.ToBase64String(GdotChat.Tests.Helpers.TestEd25519Signer.SignWithLabel("cam-del-2", new byte[] { 2 }))))),
            ("Accounts.DeleteMe [anon]", () => SendRawAsync(anon, HttpMethod.Delete, "/v1/accounts/me", null)),

            // SealedSenderController.IssueUploadTokenAsync
            ("Sealed.IssueUploadToken(groupA) [non-member B]", () => clientB.PostAsJsonAsync("/v1/sealed/attachments/upload-token", new IssueUploadTokenRequest(null, fx.GroupId, 16))),
            ("Sealed.IssueUploadToken [pending]", () => clientPending.PostAsJsonAsync("/v1/sealed/attachments/upload-token", new IssueUploadTokenRequest(fx.AuthC.UserId, null, 16))),
            ("Sealed.IssueUploadToken [anon]", () => anon.PostAsJsonAsync("/v1/sealed/attachments/upload-token", new IssueUploadTokenRequest(fx.AuthC.UserId, null, 16))),

            // SessionResetsController
            ("SessionResets.Request [pending]", () => clientPending.PostAsJsonAsync("/v1/session-resets", new SessionResetRequest(fx.AuthC.DeviceId))),
            ("SessionResets.Request [anon]", () => anon.PostAsJsonAsync("/v1/session-resets", new SessionResetRequest(fx.AuthA1.DeviceId))),
        };

        var failures = new List<string>();
        foreach (var (label, call) in scenarios)
        {
            using var res = await call();
            var body = await res.Content.ReadAsStringAsync();
            var code = (int)res.StatusCode;
            var leaked = secrets.FirstOrDefault(s => !string.IsNullOrEmpty(s) && body.Contains(s, StringComparison.Ordinal));
            if (code is not (401 or 403 or 404) || leaked is not null)
            {
                failures.Add($"{label}: HTTP {code} ({res.StatusCode}) leaked={leaked ?? "none"} body={body.Substring(0, Math.Min(body.Length, 200))}");
            }
        }

        _output.WriteLine($"Executed {scenarios.Count} non-federated scenarios; unexpected={failures.Count}");
        foreach (var f in failures) _output.WriteLine("  UNEXPECTED: " + f);
        Assert.Empty(failures);
    }

    [Fact]
    public async Task RealPostgres_PublicByDesignActions_ReturnOnlyIntendedFields()
    {
        var fx = await BuildFixtureAsync(_factory);
        using var clientB = TestFlows.ClientFor(_factory, fx.AuthB);
        using var anon = _factory.CreateClient();

        var profRes = await clientB.GetAsync($"/v1/users/{fx.AuthA1.UserId}");
        Assert.Equal(HttpStatusCode.OK, profRes.StatusCode);
        using (var doc = JsonDocument.Parse(await profRes.Content.ReadAsStringAsync()))
        {
            var keys = doc.RootElement.EnumerateObject().Select(p => p.Name).OrderBy(k => k).ToArray();
            Assert.Equal(["id", "username"], keys);
        }

        var capRes = await clientB.GetAsync($"/v1/users/{fx.AuthA1.UserId}/sealed-capabilities");
        Assert.Equal(HttpStatusCode.OK, capRes.StatusCode);
        using (var doc = JsonDocument.Parse(await capRes.Content.ReadAsStringAsync()))
        {
            foreach (var elem in doc.RootElement.EnumerateArray())
            {
                var keys = elem.EnumerateObject().Select(p => p.Name).OrderBy(k => k).ToArray();
                Assert.Equal(["allowUnidentifiedFromAnyone", "deviceId", "sealedSenderSupported"], keys);
            }
        }

        var noSec = await anon.GetAsync($"/v1/link-sessions/{fx.LinkId}/result");
        AssertDeniedNoLeak("LinkSessions.Result [no secret]", noSec, await noSec.Content.ReadAsStringAsync(), [fx.LinkSecretB64, "APPROVAL_SECRET_CIPHER"]);

        using var badReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/link-sessions/{fx.LinkId}/result");
        badReq.Headers.Add("X-Link-Secret", Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
        var badSec = await anon.SendAsync(badReq);
        AssertDeniedNoLeak("LinkSessions.Result [wrong secret]", badSec, await badSec.Content.ReadAsStringAsync(), [fx.LinkSecretB64, "APPROVAL_SECRET_CIPHER"]);

        var anonNoTok = await anon.PutAsync($"/v1/sealed/attachments/{fx.AnonAttachmentId}/chunks/0", new ByteArrayContent([1, 2, 3]));
        AssertDeniedNoLeak("Sealed.PutAnonymousChunk [no token]", anonNoTok, await anonNoTok.Content.ReadAsStringAsync(), [fx.AnonUploadToken]);

        var anonCompNoTok = await anon.PostAsync($"/v1/sealed/attachments/{fx.AnonAttachmentId}/complete", null);
        AssertDeniedNoLeak("Sealed.CompleteAnonymous [no token]", anonCompNoTok, await anonCompNoTok.Content.ReadAsStringAsync(), [fx.AnonUploadToken]);

        var anonDelNoTok = await anon.DeleteAsync($"/v1/sealed/attachments/{fx.AnonAttachmentId}");
        AssertDeniedNoLeak("Sealed.DeleteAnonymous [no token]", anonDelNoTok, await anonDelNoTok.Content.ReadAsStringAsync(), [fx.AnonUploadToken]);
    }

    private WebApplicationFactory<Program> CreateFederatedFactory(
        string ownDomain,
        string peerBDomain,
        string peerBPubB64,
        string peerCDomain,
        string peerCPubB64)
    {
        var serverSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        return _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", ownDomain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            builder.UseSetting("Federation:Peers:0:Domain", peerBDomain);
            builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5998");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", peerBPubB64);
            builder.UseSetting("Federation:Peers:0:Enabled", "true");
            builder.UseSetting("Federation:Peers:1:Domain", peerCDomain);
            builder.UseSetting("Federation:Peers:1:BaseUrl", "http://127.0.0.1:5997");
            builder.UseSetting("Federation:Peers:1:PublicKeyBase64", peerCPubB64);
            builder.UseSetting("Federation:Peers:1:Enabled", "true");
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IFederationHttpClient>();
                services.AddSingleton<IFederationHttpClient>(new StubFederationHttpClient());
            });
        });
    }

    private static HttpRequestMessage BuildSignedS2S(
        Ed25519FederationSigner signer,
        HttpMethod method,
        string pathAndQuery,
        string originDomain,
        string destDomain,
        object? jsonPayload = null)
    {
        var bodyStr = jsonPayload is null ? string.Empty : JsonSerializer.Serialize(jsonPayload, JsonOpts);
        var bodyBytes = string.IsNullOrEmpty(bodyStr) ? Array.Empty<byte>() : Encoding.UTF8.GetBytes(bodyStr);
        var signed = S2SRequestSigner.Sign(signer, method.Method, pathAndQuery, bodyBytes, originDomain, destDomain);

        var req = new HttpRequestMessage(method, pathAndQuery);
        req.Headers.Add(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.Add(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.Add(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.Add(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.Add(S2SHeaders.Signature, signed.SignatureBase64);
        if (bodyBytes.Length > 0)
            req.Content = new StringContent(bodyStr, Encoding.UTF8, "application/json");
        return req;
    }

    [Fact]
    public async Task RealPostgres_FederationProxyAndS2S_CrossUserAndPeerSpoofingMatrix()
    {
        const string ownDomain = "server-a.example";
        const string peerBDomain = "peer-b.example";
        const string peerCDomain = "peer-c.example";

        using var peerBSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var peerCSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));

        using var fedHost = CreateFederatedFactory(
            ownDomain,
            peerBDomain, Convert.ToBase64String(peerBSigner.PublicKey),
            peerCDomain, Convert.ToBase64String(peerCSigner.PublicKey));

        var authA = await RegisterAccountAsync(fedHost);
        var authB = await RegisterAccountAsync(fedHost);
        var authC = await RegisterAccountAsync(fedHost);
        using var clientA = TestFlows.ClientFor(fedHost, authA);
        using var clientB = TestFlows.ClientFor(fedHost, authB);
        using var clientPending = TestFlows.ClientFor(fedHost, await AddPendingDeviceAsync(fedHost, authA));
        using var anon = fedHost.CreateClient();

        var groupMeta = Convert.ToBase64String(Encoding.UTF8.GetBytes("FED_GROUP_SECRET_META"));
        var group = await SignedGroup.CreateAsync(clientA, authA, [authC], null);
        var remoteMemberId = Guid.NewGuid();

        using (var scope = fedHost.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.FederatedGroupRoutes.AddRange(
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = group.Id,
                    HomeServerDomain = ownDomain,
                    RemoteUserId = authA.UserId,
                    RemoteServerDomain = ownDomain,
                    Role = "admin",
                    JoinedAt = DateTimeOffset.UtcNow,
                },
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = group.Id,
                    HomeServerDomain = ownDomain,
                    RemoteUserId = remoteMemberId,
                    RemoteServerDomain = peerCDomain,
                    Role = "member",
                    JoinedAt = DateTimeOffset.UtcNow,
                });
            db.GroupMembershipOps.Add(new GroupMembershipOpRecord
            {
                Id = Guid.NewGuid(),
                GroupId = group.Id,
                Epoch = 99,
                Body = Encoding.UTF8.GetBytes("FED_OP_SECRET_BODY"),
                Signature = Encoding.UTF8.GetBytes("FED_OP_SECRET_SIG"),
                SignerUserId = authA.UserId,
                SignerDeviceId = authA.DeviceId,
                CreatedAt = DateTimeOffset.UtcNow,
            });
            await db.SaveChangesAsync();
        }

        using var s2sClient = fedHost.CreateClient();

        // 1. Spoofed OriginServerDomain in POST /v1/s2s/messages
        var spoofMsgReq = BuildSignedS2S(peerBSigner, HttpMethod.Post, "/v1/s2s/messages", peerBDomain, ownDomain,
            new S2SDeliverMessageRequest($"idem-{Guid.NewGuid():N}", peerCDomain, authA.UserId, authA.DeviceId, 3, "AAAA"));
        var spoofMsgRes = await s2sClient.SendAsync(spoofMsgReq);
        Assert.Equal(HttpStatusCode.Forbidden, spoofMsgRes.StatusCode);
        Assert.Contains("ORIGIN_MISMATCH", await spoofMsgRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 2. Spoofed HomeServerDomain in POST /v1/s2s/groups/{groupId}/sync
        var spoofSyncReq = BuildSignedS2S(peerBSigner, HttpMethod.Post, $"/v1/s2s/groups/{group.Id}/sync", peerBDomain, ownDomain,
            new S2SGroupSyncRequest(group.Id, peerCDomain, null, [new FederatedGroupMemberRouteDto(authB.UserId, peerBDomain, "admin", true)], []));
        var spoofSyncRes = await s2sClient.SendAsync(spoofSyncReq);
        Assert.Equal(HttpStatusCode.Forbidden, spoofSyncRes.StatusCode);
        Assert.Contains("ONLY_HOME_SERVER_MAY_SYNC_GROUP", await spoofSyncRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 3. Non-participating peer-b reads GET /v1/s2s/groups/{groupId}/ops
        var s2sOpsReq = BuildSignedS2S(peerBSigner, HttpMethod.Get, $"/v1/s2s/groups/{group.Id}/ops", peerBDomain, ownDomain);
        var s2sOpsRes = await s2sClient.SendAsync(s2sOpsReq);
        var s2sOpsBody = await s2sOpsRes.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Forbidden, s2sOpsRes.StatusCode);
        Assert.Contains("PEER_NOT_IN_GROUP", s2sOpsBody, StringComparison.Ordinal);
        Assert.DoesNotContain(remoteMemberId.ToString(), s2sOpsBody, StringComparison.OrdinalIgnoreCase);

        // 4. Non-participating peer-b delivers group envelopes
        var s2sGrpMsgReq = BuildSignedS2S(peerBSigner, HttpMethod.Post, $"/v1/s2s/groups/{group.Id}/messages", peerBDomain, ownDomain,
            new S2SGroupMessagesRequest(peerBDomain, [new S2SGroupMessageItemDto($"k-{Guid.NewGuid():N}", authA.UserId, authA.DeviceId, 3, "AAAA")]));
        var s2sGrpMsgRes = await s2sClient.SendAsync(s2sGrpMsgReq);
        Assert.Equal(HttpStatusCode.Forbidden, s2sGrpMsgRes.StatusCode);
        Assert.Contains("GROUP_ROUTE_NOT_AUTHORIZED", await s2sGrpMsgRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 5. peer-b downloads attachment without capability token
        var s2sAttReq = BuildSignedS2S(peerBSigner, HttpMethod.Get, $"/v1/s2s/attachments/{Guid.NewGuid()}", peerBDomain, ownDomain);
        var s2sAttRes = await s2sClient.SendAsync(s2sAttReq);
        Assert.Equal(HttpStatusCode.Forbidden, s2sAttRes.StatusCode);
        Assert.Contains("INVALID_DOWNLOAD_TOKEN", await s2sAttRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 6. Unauth call to S2S endpoint fails
        var s2sUnauth = await anon.GetAsync($"/v1/s2s/groups/{group.Id}/ops");
        Assert.True((int)s2sUnauth.StatusCode is 401 or 403 or 404);

        // FederationProxyController checks
        var proxyOpsAnon = await anon.GetAsync($"/v1/federation/groups/{group.Id}/ops");
        Assert.Equal(HttpStatusCode.Unauthorized, proxyOpsAnon.StatusCode);

        var proxyOpsB = await clientB.GetAsync($"/v1/federation/groups/{group.Id}/ops");
        var proxyOpsBBody = await proxyOpsB.Content.ReadAsStringAsync();

        var proxySyncB = await clientB.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            group.Id,
            null,
            [new FederatedGroupMemberRouteDto(authB.UserId, ownDomain, "admin", true)],
            []));
        var proxySyncBBody = await proxySyncB.Content.ReadAsStringAsync();

        var proxySendB = await clientB.PostAsJsonAsync($"/v1/federation/groups/{group.Id}/messages", new FederatedGroupSendRequest(
            [new FederatedGroupMessageEnvelopeDto(peerCDomain, remoteMemberId, Guid.NewGuid(), 3, "AAAA")]));
        var proxySendBBody = await proxySendB.Content.ReadAsStringAsync();

        var proxyAttNoTok = await clientB.GetAsync($"/v1/federation/attachments/{peerCDomain}/{Guid.NewGuid()}");
        var proxyAttNoTokBody = await proxyAttNoTok.Content.ReadAsStringAsync();

        var proxyOpsPending = await clientPending.GetAsync($"/v1/federation/groups/{group.Id}/ops");

        _output.WriteLine($"FederationProxy.GetGroupOps [B]: HTTP {(int)proxyOpsB.StatusCode} body={proxyOpsBBody.Substring(0, Math.Min(proxyOpsBBody.Length, 250))}");
        _output.WriteLine($"FederationProxy.SyncGroup [B]: HTTP {(int)proxySyncB.StatusCode} body={proxySyncBBody.Substring(0, Math.Min(proxySyncBBody.Length, 250))}");
        _output.WriteLine($"FederationProxy.SendGroupMessages [B]: HTTP {(int)proxySendB.StatusCode} body={proxySendBBody.Substring(0, Math.Min(proxySendBBody.Length, 250))}");
        _output.WriteLine($"FederationProxy.DownloadAttachment [B no tok]: HTTP {(int)proxyAttNoTok.StatusCode} body={proxyAttNoTokBody.Substring(0, Math.Min(proxyAttNoTokBody.Length, 250))}");
        _output.WriteLine($"FederationProxy.GetGroupOps [pending]: HTTP {(int)proxyOpsPending.StatusCode}");

        var proxySyncAnon = await anon.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(group.Id, null, [new FederatedGroupMemberRouteDto(authB.UserId, ownDomain, "admin", true)], []));
        Assert.Equal(HttpStatusCode.Unauthorized, proxySyncAnon.StatusCode);
        var proxySyncPending = await clientPending.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(group.Id, null, [new FederatedGroupMemberRouteDto(authB.UserId, ownDomain, "admin", true)], []));
        Assert.Equal(HttpStatusCode.Forbidden, proxySyncPending.StatusCode);

        var proxySendAnon = await anon.PostAsJsonAsync($"/v1/federation/groups/{group.Id}/messages", new FederatedGroupSendRequest([new FederatedGroupMessageEnvelopeDto(peerCDomain, remoteMemberId, Guid.NewGuid(), 3, "AAAA")]));
        Assert.Equal(HttpStatusCode.Unauthorized, proxySendAnon.StatusCode);
        var proxySendPending = await clientPending.PostAsJsonAsync($"/v1/federation/groups/{group.Id}/messages", new FederatedGroupSendRequest([new FederatedGroupMessageEnvelopeDto(peerCDomain, remoteMemberId, Guid.NewGuid(), 3, "AAAA")]));
        Assert.Equal(HttpStatusCode.Forbidden, proxySendPending.StatusCode);

        Assert.True((int)proxyAttNoTok.StatusCode is 400 or 401 or 403 or 404);
        Assert.True((int)proxyOpsPending.StatusCode is 401 or 403 or 404);

        AssertDeniedNoLeak("FederationProxy.GetGroupOps [B]", proxyOpsB, proxyOpsBBody, ["FED_GROUP_SECRET_META", "FED_OP_SECRET_BODY", remoteMemberId.ToString()]);
        AssertDeniedNoLeak("FederationProxy.SyncGroup [B]", proxySyncB, proxySyncBBody, ["FED_GROUP_SECRET_META", "FED_OP_SECRET_BODY", remoteMemberId.ToString()]);
        AssertDeniedNoLeak("FederationProxy.SendGroupMessages [B]", proxySendB, proxySendBBody, ["FED_GROUP_SECRET_META", "FED_OP_SECRET_BODY", remoteMemberId.ToString()]);

        var observedLeakKeys = new SortedSet<string>(StringComparer.Ordinal);
        if ((int)proxyOpsB.StatusCode is >= 200 and < 300) observedLeakKeys.Add("FederationProxyController.GetGroupOpsAsync");
        if ((int)proxySyncB.StatusCode is >= 200 and < 300) observedLeakKeys.Add("FederationProxyController.SyncGroupAsync");
        if ((int)proxySendB.StatusCode is >= 200 and < 300) observedLeakKeys.Add("FederationProxyController.SendGroupMessagesAsync");

        using (var verifyScope = fedHost.Services.CreateScope())
        {
            var vdb = verifyScope.ServiceProvider.GetRequiredService<AppDbContext>();
            var grpAfter = vdb.ChatGroups.AsNoTracking().Single(g => g.Id == group.Id);
            var bMember = vdb.GroupMembers.AsNoTracking().SingleOrDefault(m => m.GroupId == group.Id && m.UserId == authB.UserId);
            var metaOverwritten = grpAfter.EncryptedMetadata is not null && Encoding.UTF8.GetString(grpAfter.EncryptedMetadata) == "ATTACKER_OVERWRITE";
            var outboxCount = vdb.FederatedOutbox.AsNoTracking().Count(o => o.EndpointPath.Contains(group.Id.ToString()));
            _output.WriteLine($"DB_EFFECT SyncGroup[B]: metaOverwritten={metaOverwritten} bInjectedRole={bMember?.Role.ToString() ?? "none"} outboxDispatchedForB={outboxCount}");
            Assert.False(metaOverwritten, "SEC-54: non-member must not overwrite EncryptedMetadata.");
            Assert.Null(bMember);
            Assert.Equal(0, outboxCount);
        }

        // Strict equality: fails on ANY new leak AND fails if a known leak is fixed without updating KnownLeaks + KnownLeakCaps.
        var expectedLeakKeys = new SortedSet<string>(KnownLeaks.Keys, StringComparer.Ordinal);
        Assert.Equal(expectedLeakKeys, observedLeakKeys);
        Assert.Empty(EndpointSecurityGuardsTests.CheckAllowlistCaps(KnownLeaks.Values.Select(v => v.TrackerId), KnownLeakCaps));
    }

    [Fact]
    public async Task RealPostgres_FederationProxy_SendMessageAsync_CrossUserPendingAndUnauth()
    {
        const string ownDomain = "server-a.example";
        const string peerBDomain = "peer-b.example";
        const string peerCDomain = "peer-c.example";
        const string disallowedDomain = "untrusted-d.example";

        using var peerBSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var peerCSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var fedHost = CreateFederatedFactory(
            ownDomain,
            peerBDomain, Convert.ToBase64String(peerBSigner.PublicKey),
            peerCDomain, Convert.ToBase64String(peerCSigner.PublicKey));

        var authA = await RegisterAccountAsync(fedHost);
        var authB = await RegisterAccountAsync(fedHost);
        var authC = await RegisterAccountAsync(fedHost);
        using var clientA = TestFlows.ClientFor(fedHost, authA);
        using var clientB = TestFlows.ClientFor(fedHost, authB);
        using var clientPending = TestFlows.ClientFor(fedHost, await AddPendingDeviceAsync(fedHost, authA));
        using var anon = fedHost.CreateClient();

        var group = await SignedGroup.CreateAsync(clientA, authA, [authC], null);
        var validReq = new FederatedSendMessageRequest(
            RecipientServerDomain: peerBDomain,
            RecipientUserId: Guid.NewGuid(),
            RecipientDeviceId: Guid.NewGuid(),
            MessageType: 3,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("CIPHER_HELLO")),
            ClientMessageId: $"cid-{Guid.NewGuid():N}");

        // 1. Unauthenticated must be 401.
        var anonRes = await anon.PostAsJsonAsync("/v1/federation/messages", validReq);
        Assert.Equal(HttpStatusCode.Unauthorized, anonRes.StatusCode);

        // 2. Pending device must be rejected by [RequireActiveDevice].
        var pendingRes = await clientPending.PostAsJsonAsync("/v1/federation/messages", validReq);
        Assert.True((int)pendingRes.StatusCode is 401 or 403,
            $"Pending device must not send federated messages (got {(int)pendingRes.StatusCode}).");

        // 3. Disallowed remote peer must be rejected with 403 PEER_NOT_ALLOWED.
        var badPeerRes = await clientB.PostAsJsonAsync("/v1/federation/messages", validReq with
        {
            RecipientServerDomain = disallowedDomain,
            ClientMessageId = $"cid-{Guid.NewGuid():N}",
        });
        Assert.Equal(HttpStatusCode.Forbidden, badPeerRes.StatusCode);

        // 4. Active owner A sending a 1:1 message to an allow-listed peer succeeds (delivered to stub).
        var ownerRes = await clientA.PostAsJsonAsync("/v1/federation/messages", validReq);
        Assert.Equal(HttpStatusCode.OK, ownerRes.StatusCode);

        // 5. Cross-user check: non-member B passing A's private GroupId must be denied and not enqueue outbox work.
        var crossGroupCid = $"cross-grp-{Guid.NewGuid():N}";
        var crossGroupRes = await clientB.PostAsJsonAsync("/v1/federation/messages", new FederatedSendMessageRequest(
            RecipientServerDomain: peerBDomain,
            RecipientUserId: authC.UserId,
            RecipientDeviceId: authC.DeviceId,
            MessageType: 3,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("ATTACKER_GROUP_SPOOF")),
            ClientMessageId: crossGroupCid,
            GroupId: group.Id));
        var crossGroupBody = await crossGroupRes.Content.ReadAsStringAsync();

        int crossOutboxCount;
        using (var verifyScope = fedHost.Services.CreateScope())
        {
            var vdb = verifyScope.ServiceProvider.GetRequiredService<AppDbContext>();
            crossOutboxCount = vdb.FederatedOutbox.AsNoTracking().Count(o => o.IdempotencyKey == crossGroupCid);
        }

        Assert.True(
            crossGroupRes.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.NotFound && crossOutboxCount == 0,
            $"CROSS-USER LEAK in FederationProxyController.SendMessageAsync: non-member B passed A's GroupId={group.Id} and got HTTP {(int)crossGroupRes.StatusCode} (outboxRows={crossOutboxCount}, body={crossGroupBody}). " +
            "Fix: Validate caller membership in request.GroupId before queuing/relaying when GroupId is non-null.");
    }
}
