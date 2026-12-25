using System.Reflection;
using GdotChat.Api.Security;
using GdotChat.Infrastructure.Hubs;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Microsoft.AspNetCore.Mvc.Routing;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.SignalR;

namespace GdotChat.Tests.Security;

/// <summary>
/// Regression guard for write endpoints (POST/PUT/PATCH/DELETE) in GdotChat.Api:
/// every write action must declare both a body size limit and a rate limit.
///
/// Reality check against Program.cs:
///  - Program.cs configures a generous ASP.NET Core GlobalLimiter safety net (SEC-42/SEC-48),
///    but this guard intentionally does NOT treat GlobalLimiter as satisfying the per-endpoint
///    rate-limit requirement: every write action must still declare [EnableRateLimiting]
///    (or [ServiceFilter(typeof(S2SAuthFilter))] which enforces per-peer limits for /v1/s2s/*).
///  - Kestrel and GlobalRequestBodySizeMiddleware enforce a 2 MiB global MaxRequestBodySize
///    (SEC-43 Option 3). Bodiless DELETE actions need no per-action attribute, and the 40 endpoints
///    reclassified to GLOBAL-CAP-COVERED inherit that 2 MiB cap while SEC-47 chunk uploads use
///    [DisableRequestSizeLimit] + runtime IHttpMaxRequestBodySizeFeature limits.
///  - SignalR hubs (MessageRelayHub, NotifyHub) expose zero client-invocable methods.
///
/// Ratchet allow-list:
///  - Adding any new unguarded write action fails immediately.
///  - Fixing an allow-listed gap requires removing its entry here; stale entries fail the test.
///  - Entries match exact "ControllerName.ActionName" (no line numbers).
/// </summary>
public sealed class WriteEndpointLimitsTests
{
    public sealed record AllowlistEntry(string TrackerId, string Reason);

    public sealed record AuditResult(
        IReadOnlyList<string> AllWriteActions,
        IReadOnlyList<string> UnexpectedViolations,
        IReadOnlyList<string> StaleAllowlistEntries);

    /// <summary>
    /// Known gaps as of 9645f3f. Each entry records the missing requirement(s) and tracker ID.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> KnownGaps =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            // --- SEC-35 cleared: RelayEnvelopeAsync now has declarative [RequestSizeLimit]/[EnforceBodySizeLimit]
            //     (1 MiB default) and S2SAuthFilter enforces the tighter cap before buffering/deserialization.
            //     Rate limiting remains enforced by S2SAuthFilter + _meshRateLimiters.Relay. ---
            // --- S2S federation actions covered by S2SAuthFilter (streamed MaxS2SRequestBodyBytes + per-peer limiter) ---
            ["S2SFederationController.RelayEnvelopeAsync"] = new(
                "S2S-FILTER-COVERED",
                "Has declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (SEC-35); rate limit enforced by S2SAuthFilter + _meshRateLimiters.Relay rather than [EnableRateLimiting]."),
            ["S2SFederationController.DeliverMessageAsync"] = new(
                "S2S-FILTER-COVERED",
                "No [RequestSizeLimit]/[EnableRateLimiting] attribute; enforced by S2SAuthFilter (streamed cap + per-peer limiter)."),
            ["S2SFederationController.SyncGroupAsync"] = new(
                "S2S-FILTER-COVERED",
                "No [RequestSizeLimit]/[EnableRateLimiting] attribute; enforced by S2SAuthFilter (streamed cap + per-peer limiter)."),
            ["S2SFederationController.DeliverGroupMessagesAsync"] = new(
                "S2S-FILTER-COVERED",
                "No [RequestSizeLimit]/[EnableRateLimiting] attribute; enforced by S2SAuthFilter (streamed cap + per-peer limiter)."),
            ["S2SFederationController.ReceiveRouteAnnouncement"] = new(
                "S2S-FILTER-COVERED",
                "No [RequestSizeLimit]/[EnableRateLimiting] attribute; enforced by S2SAuthFilter + _meshRateLimiters.Routes."),
            ["S2SFederationController.ReceiveRelayReceipt"] = new(
                "S2S-FILTER-COVERED",
                "No [RequestSizeLimit]/[EnableRateLimiting] attribute; enforced by S2SAuthFilter (streamed cap + per-peer limiter)."),
            ["S2SFederationController.RetireGroupRouteAsync"] = new(
                "S2S-FILTER-COVERED",
                "SEC-36 route-retire endpoint; enforced by S2SAuthFilter (streamed cap + per-peer limiter)."),

            // --- Chunk uploads using [DisableRequestSizeLimit] + runtime IHttpMaxRequestBodySizeFeature ---
            ["AttachmentsController.PutChunkAsync"] = new(
                "SEC-47",
                "Uses [DisableRequestSizeLimit] and sets IHttpMaxRequestBodySizeFeature at runtime (has rate limit)."),
            ["HistoryBlobsController.PutChunkAsync"] = new(
                "SEC-47",
                "Uses [DisableRequestSizeLimit] and sets IHttpMaxRequestBodySizeFeature at runtime (has rate limit)."),
            ["SealedSenderController.PutAnonymousChunkAsync"] = new(
                "SEC-47",
                "Uses [DisableRequestSizeLimit] and sets IHttpMaxRequestBodySizeFeature at runtime (has rate limit)."),

            // --- SEC-42 cleared: all 13 actions now have explicit [EnableRateLimiting].
            //     The 2 bodiless DELETEs (AttachmentsController.DeleteAsync, HistoryBlobsController.DeleteAsync)
            //     are fully compliant; the 11 actions below still lack declarative body size limits (SEC-43). ---
            ["AttachmentsController.CompleteAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["AttachmentsController.DownloadCompleteAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["AuthController.LogoutAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["AuthController.IssueNotifyTokenAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["DevicesController.UpdateDeliveryAccessAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["HistoryBlobsController.CompleteAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["HistoryBlobsController.DownloadCompleteAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["LinkSessionsController.ApproveAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["LinkSessionsController.CosignDraftAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["LinkSessionsController.CosignAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["MessagesController.AckAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] (SEC-42) but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),

            // --- Test-only controller (returns 404 unless Testing AND GDOT_TEST_HOOKS=1) ---
            ["TestHooksController.HideMembership"] = new(
                "TEST-ONLY",
                "Returns 404 outside Testing+GDOT_TEST_HOOKS=1; missing rate and declarative size limit attributes."),
            ["TestHooksController.GhostMember"] = new(
                "TEST-ONLY",
                "Returns 404 outside Testing+GDOT_TEST_HOOKS=1; missing rate and declarative size limit attributes."),
            ["TestHooksController.SetClock"] = new(
                "TEST-ONLY",
                "Returns 404 outside Testing+GDOT_TEST_HOOKS=1; missing rate and declarative size limit attributes."),
            ["TestHooksController.Fork"] = new(
                "TEST-ONLY",
                "Returns 404 outside Testing+GDOT_TEST_HOOKS=1; missing rate and declarative size limit attributes."),
            ["TestHooksController.Unfork"] = new(
                "TEST-ONLY",
                "Returns 404 outside Testing+GDOT_TEST_HOOKS=1; missing rate and declarative size limit attributes."),

            // --- Rate-limited endpoints covered by the lowered 2 MiB global MaxRequestBodySize (SEC-43 Option 3) ---
            ["AccountsController.CreateAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] but lacks declarative [RequestSizeLimit]/[EnforceBodySizeLimit] (relies on Kestrel ~30 MB global limit)."),
            ["AccountsController.DeleteMeAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Has [EnableRateLimiting] but takes [FromBody] without declarative [RequestSizeLimit]/[EnforceBodySizeLimit]."),
            ["AccountsController.SubmitAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["AttachmentsController.CreateAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["AuthController.RefreshAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["AuthController.CreateChallengeAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["AuthController.VerifyChallengeAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["FederationProxyController.SendMessageAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["FederationProxyController.SyncGroupAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["FederationProxyController.SendGroupMessagesAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["GroupsController.CreateAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["GroupsController.AddMembersAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["GroupsController.RemoveMemberAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["GroupsController.LeaveAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["GroupsController.ConfirmAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["GroupsController.SendAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["GroupsController.UpdateDeliveryAccessAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["HistoryBlobsController.CreateAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["KtController.SubmitCosignatureAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["LinkSessionsController.CreateAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["MessagesController.SendAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["PushController.SetMyPushTokenAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["PushController.ProbeAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["SealedSenderController.SendSealedMessageAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["SealedSenderController.SendSealedGroupMessageAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["SealedSenderController.IssueUploadTokenAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["SealedSenderController.CreateAnonymousAttachmentAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["SealedSenderController.CompleteAnonymousAttachmentAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
            ["SessionResetsController.RequestAsync"] = new(
                "GLOBAL-CAP-COVERED",
                "Covered by 2 MiB global MaxRequestBodySize + GlobalRequestBodySizeMiddleware (SEC-43 Option 3)."),
        };

    /// <summary>Strict per-tracker-ID ratchet caps for KnownGaps.</summary>
    public static readonly IReadOnlyDictionary<string, int> KnownGapCaps =
        new Dictionary<string, int>(StringComparer.Ordinal)
        {
            ["S2S-FILTER-COVERED"] = 7,
            ["GLOBAL-CAP-COVERED"] = 40,
            ["SEC-47"] = 3,
            ["TEST-ONLY"] = 5,
        };
    private static readonly HashSet<string> WriteHttpMethods =
        new(StringComparer.OrdinalIgnoreCase) { "POST", "PUT", "PATCH", "DELETE" };

    public static AuditResult AuditControllers(
        IEnumerable<Type> controllerTypes,
        IReadOnlyDictionary<string, AllowlistEntry> allowlist)
    {
        var allActions = new List<string>();
        var violations = new Dictionary<string, string>(StringComparer.Ordinal);

        foreach (var controller in controllerTypes.OrderBy(t => t.Name, StringComparer.Ordinal))
        {
            if (controller.IsAbstract || !typeof(ControllerBase).IsAssignableFrom(controller))
                continue;

            var classHasRateLimit = controller.GetCustomAttributes<EnableRateLimitingAttribute>(inherit: true).Any();
            var classHasDisableRateLimit = controller.GetCustomAttributes<DisableRateLimitingAttribute>(inherit: true).Any();
            var classHasSizeLimit = HasDeclarativeSizeLimit(controller.GetCustomAttributes(inherit: true));
            var classHasDisableSizeLimit = controller.GetCustomAttributes<DisableRequestSizeLimitAttribute>(inherit: true).Any();

            var methods = controller.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                .OrderBy(m => m.Name, StringComparer.Ordinal);

            foreach (var method in methods)
            {
                var httpAttrs = method.GetCustomAttributes<HttpMethodAttribute>(inherit: true).ToList();
                var methodsSet = httpAttrs.SelectMany(a => a.HttpMethods).ToHashSet(StringComparer.OrdinalIgnoreCase);
                if (!methodsSet.Any(WriteHttpMethods.Contains))
                    continue;

                var key = $"{controller.Name}.{method.Name}";
                allActions.Add(key);

                var methodAttrs = method.GetCustomAttributes(inherit: true);
                var hasRateLimit =
                    methodAttrs.OfType<EnableRateLimitingAttribute>().Any()
                    || (classHasRateLimit && !methodAttrs.OfType<DisableRateLimitingAttribute>().Any());
                var explicitlyDisabledRateLimit =
                    methodAttrs.OfType<DisableRateLimitingAttribute>().Any() || (classHasDisableRateLimit && !methodAttrs.OfType<EnableRateLimitingAttribute>().Any());

                var hasSizeLimit = HasDeclarativeSizeLimit(methodAttrs) || classHasSizeLimit;
                var hasDisableSizeLimit =
                    methodAttrs.OfType<DisableRequestSizeLimitAttribute>().Any() || classHasDisableSizeLimit;

                var isBodilessDeleteOnly =
                    methodsSet.Count == 1
                    && methodsSet.Contains("DELETE")
                    && !method.GetParameters().Any(p =>
                        p.GetCustomAttribute<FromBodyAttribute>() is not null
                        || p.GetCustomAttribute<FromFormAttribute>() is not null);

                var reasons = new List<string>();
                if (!hasRateLimit || explicitlyDisabledRateLimit)
                    reasons.Add(explicitlyDisabledRateLimit ? "rate limit explicitly disabled" : "missing [EnableRateLimiting]");

                if (hasDisableSizeLimit)
                    reasons.Add("has [DisableRequestSizeLimit]");
                else if (!hasSizeLimit && !isBodilessDeleteOnly)
                    reasons.Add("missing [RequestSizeLimit]/[EnforceBodySizeLimit]");

                if (reasons.Count > 0)
                    violations[key] = string.Join("; ", reasons);
            }
        }

        var unexpected = violations
            .Where(kv => !allowlist.ContainsKey(kv.Key))
            .Select(kv => $"{kv.Key}: {kv.Value}")
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToList();

        var stale = allowlist.Keys
            .Where(k => !violations.ContainsKey(k))
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToList();

        return new AuditResult(allActions, unexpected, stale);
    }

    private static bool HasDeclarativeSizeLimit(object[] attributes) =>
        attributes.Any(a =>
            a is RequestSizeLimitAttribute
            || string.Equals(a.GetType().Name, "EnforceBodySizeLimitAttribute", StringComparison.Ordinal));

    public static IReadOnlyList<string> FindClientInvocableHubMethods(IEnumerable<Type> hubTypes)
    {
        var excluded = new HashSet<string>(StringComparer.Ordinal)
        {
            nameof(Hub.OnConnectedAsync),
            nameof(Hub.OnDisconnectedAsync),
        };
        var found = new List<string>();
        foreach (var hub in hubTypes.OrderBy(t => t.Name, StringComparer.Ordinal))
        {
            if (hub.IsAbstract || !typeof(Hub).IsAssignableFrom(hub))
                continue;
            foreach (var m in hub.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly))
            {
                if (m.IsSpecialName || excluded.Contains(m.Name))
                    continue;
                found.Add($"{hub.Name}.{m.Name}");
            }
        }
        return found;
    }

    [Fact]
    public void RealApiControllers_HaveNoUnexpectedWriteEndpointLimitGaps_AndNoStaleAllowlistEntries()
    {
        var controllers = typeof(Program).Assembly
            .GetExportedTypes()
            .Where(t => !t.IsAbstract && typeof(ControllerBase).IsAssignableFrom(t))
            .ToList();

        var result = AuditControllers(controllers, KnownGaps);
        Assert.NotEmpty(result.AllWriteActions);
        Assert.Empty(result.UnexpectedViolations);
        Assert.Empty(result.StaleAllowlistEntries);

        var capIssues = EndpointSecurityGuardsTests.CheckAllowlistCaps(
            KnownGaps.Values.Select(v => v.TrackerId),
            KnownGapCaps);
        Assert.Empty(capIssues);
    }

    [Fact]
    public void RealSignalRHubs_ExposeZeroClientInvocableMethods()
    {
        var hubs = new[] { typeof(MessageRelayHub), typeof(NotifyHub) };
        Assert.Empty(FindClientInvocableHubMethods(hubs));
    }

    [Fact]
    public void Fixture_AllowsProperlyAnnotatedEndpoints_AndBodilessDeletes()
    {
        var result = AuditControllers(
            [typeof(FixtureGoodController)],
            new Dictionary<string, AllowlistEntry>());

        Assert.Equal(4, result.AllWriteActions.Count);
        Assert.Empty(result.UnexpectedViolations);
        Assert.Empty(result.StaleAllowlistEntries);
    }

    [Fact]
    public void Fixture_FlagsMissingRateLimit_MissingSizeLimit_DisableSizeLimit_AndStaleAllowlist()
    {
        var allowlist = new Dictionary<string, AllowlistEntry>
        {
            [$"{nameof(FixtureGoodController)}.GoodPost"] = new("FIX", "Now compliant."),
        };

        var result = AuditControllers(
            [typeof(FixtureGoodController), typeof(FixtureBadController)],
            allowlist);

        Assert.Equal(4, result.UnexpectedViolations.Count);
        Assert.Contains(result.UnexpectedViolations, v => v.Contains("NoRateLimit") && v.Contains("missing [EnableRateLimiting]"));
        Assert.Contains(result.UnexpectedViolations, v => v.Contains("NoSizeLimit") && v.Contains("missing [RequestSizeLimit]"));
        Assert.Contains(result.UnexpectedViolations, v => v.Contains("DisabledSize") && v.Contains("[DisableRequestSizeLimit]"));
        Assert.Contains(result.UnexpectedViolations, v => v.Contains("DeleteWithBody") && v.Contains("missing [RequestSizeLimit]"));
        Assert.Equal([$"{nameof(FixtureGoodController)}.GoodPost"], result.StaleAllowlistEntries);
    }

    [Fact]
    public void Fixture_FlagsClientInvocableSignalRHubMethod()
    {
        var methods = FindClientInvocableHubMethods([typeof(FixtureBadHub)]);
        Assert.Equal([$"{nameof(FixtureBadHub)}.SendClientPayload"], methods);
    }

    // --- Isolated synthetic fixtures (not part of GdotChat.Api) ---

    [AttributeUsage(AttributeTargets.Method | AttributeTargets.Class)]
    private sealed class EnforceBodySizeLimitAttribute : Attribute;

    [ApiController]
    private sealed class FixtureGoodController : ControllerBase
    {
        [HttpPost("good")]
        [EnableRateLimiting("p")]
        [RequestSizeLimit(1024)]
        public IActionResult GoodPost() => Ok();

        [HttpPut("custom")]
        [EnableRateLimiting("p")]
        [EnforceBodySizeLimit]
        public IActionResult GoodCustomSize() => Ok();

        [HttpPatch("class-size")]
        [EnableRateLimiting("p")]
        [RequestSizeLimit(2048)]
        public IActionResult GoodPatch() => Ok();

        [HttpDelete("item/{id:guid}")]
        [EnableRateLimiting("p")]
        public IActionResult BodilessDelete(Guid id) => NoContent();
    }

    [ApiController]
    private sealed class FixtureBadController : ControllerBase
    {
        [HttpPost("no-rate")]
        [RequestSizeLimit(1024)]
        public IActionResult NoRateLimit() => Ok();

        [HttpPost("no-size")]
        [EnableRateLimiting("p")]
        public IActionResult NoSizeLimit() => Ok();

        [HttpPut("disabled-size")]
        [EnableRateLimiting("p")]
        [DisableRequestSizeLimit]
        public IActionResult DisabledSize() => Ok();

        [HttpDelete("del-body")]
        [EnableRateLimiting("p")]
        public IActionResult DeleteWithBody([FromBody] object body) => NoContent();
    }

    private sealed class FixtureBadHub : Hub
    {
        public Task SendClientPayload(string msg) => Task.CompletedTask;
    }
}
