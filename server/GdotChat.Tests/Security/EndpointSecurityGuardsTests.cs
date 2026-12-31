using System.Reflection;
using GdotChat.Api.Security;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Routing;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using System.Net;
using System.Security.Claims;
using GdotChat.Application.Security;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Security;

/// <summary>
/// Strengthened security regression guards for GdotChat.Api controllers:
///   (a) Declarative body size limits ([RequestSizeLimit] / [EnforceBodySizeLimit]) must be
///       &gt; 0 and &lt;= 2 MiB (2,097,152 bytes); chunk-upload runtime limits (SEC-47) and S2S/relay
///       options caps are verified against defaults.
///   (b) Every [EnableRateLimiting("policy")] name must exist in the real RateLimiterOptions
///       built by Program.cs (loaded via lightweight WebApplicationFactory with zero DB/network).
///   (c) Every controller action must require authentication ([Authorize], non-null FallbackPolicy,
///       or S2SAuthFilter). [AllowAnonymous] overriding [Authorize] is detected and must appear in
///       PublicEndpointAllowlist with exact per-tracker-ID caps.
///   (d) Sensitive GET endpoints (documented criteria below) must declare [EnableRateLimiting]
///       (or S2SAuthFilter) unless explicitly ratcheted in SensitiveGetAllowlist with exact caps.
///       The Program.cs GlobalLimiter safety net does NOT satisfy this requirement.
/// </summary>
public sealed class EndpointSecurityGuardsTests : IClassFixture<EndpointSecurityGuardsTests.NoDbApiFactory>
{
    public const long MaxAllowedDeclarativeBodyBytes = 2L * 1024L * 1024L; // 2 MiB

    public sealed record AllowlistEntry(string TrackerId, string Reason);

    public sealed record SizeValueAuditResult(
        IReadOnlyList<string> CheckedLimits,
        IReadOnlyList<string> Violations);

    public sealed record AuthAuditResult(
        IReadOnlyList<string> AllActions,
        IReadOnlyList<string> UnexpectedPublicOrUnauth,
        IReadOnlyList<string> StaleAllowlistEntries);

    public sealed record SensitiveGetAuditResult(
        IReadOnlyList<string> SensitiveGets,
        IReadOnlyList<string> UnexpectedUnrated,
        IReadOnlyList<string> StaleAllowlistEntries);

    /// <summary>
    /// Lightweight WebApplicationFactory that boots Program.cs DI/options without connecting to
    /// PostgreSQL/Redis or running migrations/background workers.
    /// </summary>
    public sealed class NoDbApiFactory : WebApplicationFactory<Program>
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            builder.UseEnvironment("Testing");
            builder.UseSetting("Jwt:SigningKey", "testing-signing-key-min-32-characters-long!!");
            builder.UseSetting("Kt:SigningKey", "Z2RvdC10ZXN0LWt0LXNlZWQtMzItYnl0ZXMtLS0tLS0=");
            builder.UseSetting("Database:MigrateOnStartup", "false");
            builder.UseSetting("ConnectionStrings:Default", "Host=127.0.0.1;Port=1;Database=unused;Username=u;Password=p");
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<IHostedService>();
            });
        }
    }

    private readonly NoDbApiFactory _factory;

    public EndpointSecurityGuardsTests(NoDbApiFactory factory) => _factory = factory;

    // --- (c) Explicit allow-list of public / non-JWT controller actions ---
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> PublicEndpointAllowlist =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            // Registration, recovery, and signed device-list submission (authenticated by Ed25519 signature or intentionally public).
            ["AccountsController.CreateAsync"] = new("PUBLIC-BY-DESIGN", "Public account registration endpoint (rate-limited by auth-register)."),
            ["AccountsController.UsernameAvailableAsync"] = new("PUBLIC-BY-DESIGN", "Public username availability check (rate-limited by username-check)."),
            ["AccountsController.RecoveryLookupAsync"] = new("PUBLIC-BY-DESIGN", "Public MIK recovery lookup (rate-limited by auth-login)."),
            ["AccountsController.SubmitAsync"] = new("PUBLIC-BY-DESIGN", "Signed device-list submission verified cryptographically by MIK/USK signature (rate-limited by auth-login)."),

            // Challenge-response login and token refresh.
            ["AuthController.RefreshAsync"] = new("PUBLIC-BY-DESIGN", "Refresh-token exchange (rate-limited by auth-refresh)."),
            ["AuthController.CreateChallengeAsync"] = new("PUBLIC-BY-DESIGN", "Login challenge issuance (rate-limited by auth-login)."),
            ["AuthController.VerifyChallengeAsync"] = new("PUBLIC-BY-DESIGN", "Login challenge verification (rate-limited by auth-login)."),

            // Public Key Transparency log & witness cosignature submission.
            ["KtController.SubmitCosignatureAsync"] = new("PUBLIC-BY-DESIGN", "Witness cosignature submission authenticated by witness Ed25519 signature (rate-limited by kt-witness)."),
            ["KtController.PublicHeadAsync"] = new("PUBLIC-BY-DESIGN", "Public signed tree head for standalone witnesses (rate-limited by kt-public)."),
            ["KtController.PublicConsistencyAsync"] = new("PUBLIC-BY-DESIGN", "Public Merkle consistency proof (rate-limited by kt-public)."),
            ["KtController.PublicKey"] = new("PUBLIC-BY-DESIGN", "Public KT signing key helper (rate-limited by kt-public)."),

            // Device pairing before the new device holds a session JWT.
            ["LinkSessionsController.CreateAsync"] = new("PUBLIC-BY-DESIGN", "New unlinked device initiates pairing (rate-limited by link-create)."),
            ["LinkSessionsController.ResultAsync"] = new("PUBLIC-BY-DESIGN", "New unlinked device polls pairing result using secret token (rate-limited by link-poll)."),

            // Unidentified (sealed-sender) delivery and upload-token-authenticated anonymous attachments.
            ["SealedSenderController.SendSealedMessageAsync"] = new("PUBLIC-BY-DESIGN", "Sealed-sender message delivery authenticated by delivery access key / policy (rate-limited by sealed-send-ip)."),
            ["SealedSenderController.SendSealedGroupMessageAsync"] = new("PUBLIC-BY-DESIGN", "Sealed-sender group message delivery (rate-limited by sealed-group-send-ip)."),
            ["SealedSenderController.CreateAnonymousAttachmentAsync"] = new("PUBLIC-BY-DESIGN", "Anonymous attachment creation gated by single-use upload token header (rate-limited by sealed-attachments-ip)."),
            ["SealedSenderController.GetAnonymousAttachmentStatusAsync"] = new("PUBLIC-BY-DESIGN", "Anonymous attachment upload status gated by upload token header (rate-limited by sealed-attachments-ip)."),
            ["SealedSenderController.PutAnonymousChunkAsync"] = new("PUBLIC-BY-DESIGN", "Anonymous attachment chunk upload gated by upload token header (rate-limited by sealed-attachments-ip)."),
            ["SealedSenderController.CompleteAnonymousAttachmentAsync"] = new("PUBLIC-BY-DESIGN", "Anonymous attachment completion gated by upload token header (rate-limited by sealed-attachments-ip)."),
            ["SealedSenderController.DeleteAnonymousAttachmentAsync"] = new("PUBLIC-BY-DESIGN", "Anonymous attachment deletion gated by upload token header (rate-limited by sealed-attachments-ip)."),
            ["ProfilePhotosController.GetAnonymousAsync"] = new("PUBLIC-BY-DESIGN", "Anonymous profile-photo ciphertext download gated by 32-byte capability token hash (rate-limited by profile-photo-download-anon + per-token + global)."),
            ["AttachmentsController.GetAnonymousChunkAsync"] = new("PUBLIC-BY-DESIGN", "Anonymous attachment chunk download gated by 32-byte capability token hash (rate-limited by attachments-chunk-download-anon + per-token + global)."),

            // Server metadata, signed APK updates, and federation discovery.
            ["ServerInfoController.GetInfo"] = new("PUBLIC-BY-DESIGN", "Public server discovery metadata."),
            ["UpdatesController.GetManifest"] = new("PUBLIC-BY-DESIGN", "Signed APK update manifest (rate-limited by updates-manifest)."),
            ["UpdatesController.GetApk"] = new("PUBLIC-BY-DESIGN", "Signed APK download (rate-limited by updates-apk)."),
            ["UpdatesController.GetApkByAbi"] = new("PUBLIC-BY-DESIGN", "Signed ABI-specific APK download (rate-limited by updates-apk)."),
            ["WellKnownFederationController.GetWellKnown"] = new("PUBLIC-BY-DESIGN", "Public /.well-known/gdot-federation discovery document."),
            ["WellKnownFederationController.GetInfo"] = new("PUBLIC-BY-DESIGN", "Public /v1/federation/info discovery document."),

            // S2S endpoints gated by S2SAuthFilter (Ed25519 request signature + timestamp + nonce).
            ["S2SFederationController.LookupUserAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.GetUserDeviceListsAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.GetPreKeysAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.DeliverMessageAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.GetAttachmentAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.SyncGroupAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.GetGroupOpsAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.DeliverGroupMessagesAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.ReceiveRouteAnnouncement"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.RelayEnvelopeAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.ReceiveRelayReceipt"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.RetireGroupRouteAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.GetProfilePhotoAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature) plus signed X-Gdot-Download-Token capability."),
            ["S2SFederationController.GetPirStatusMetaAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),
            ["S2SFederationController.QueryPirStatusAsync"] = new("S2S-FILTER-COVERED", "Authenticated by class-level S2SAuthFilter (Ed25519 request signature)."),

            // Test-only hooks (return 404 unless ASPNETCORE_ENVIRONMENT=Testing AND GDOT_TEST_HOOKS=1).
            ["TestHooksController.HideMembership"] = new("TEST-ONLY", "Returns 404 outside Testing + GDOT_TEST_HOOKS=1."),
            ["TestHooksController.GhostMember"] = new("TEST-ONLY", "Returns 404 outside Testing + GDOT_TEST_HOOKS=1."),
            ["TestHooksController.SetClock"] = new("TEST-ONLY", "Returns 404 outside Testing + GDOT_TEST_HOOKS=1."),
            ["TestHooksController.Fork"] = new("TEST-ONLY", "Returns 404 outside Testing + GDOT_TEST_HOOKS=1."),
            ["TestHooksController.Unfork"] = new("TEST-ONLY", "Returns 404 outside Testing + GDOT_TEST_HOOKS=1."),
        };

    public static readonly IReadOnlyDictionary<string, int> PublicEndpointAllowlistCaps =
        new Dictionary<string, int>(StringComparer.Ordinal)
        {
            ["PUBLIC-BY-DESIGN"] = 28, // SEC-96: GET /v1/sealed/attachments/{id} (token-gated)
            ["S2S-FILTER-COVERED"] = 15,
            ["TEST-ONLY"] = 5,
        };

    // --- (d) Sensitive GET endpoints missing [EnableRateLimiting] ---
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> SensitiveGetAllowlist =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            // S2S GET endpoints gated by S2SAuthFilter per-peer rate limiter.
            ["S2SFederationController.LookupUserAsync"] = new("S2S-FILTER-COVERED", "Per-peer rate limiting enforced by class-level S2SAuthFilter."),
            ["S2SFederationController.GetPreKeysAsync"] = new("S2S-FILTER-COVERED", "Per-peer rate limiting enforced by class-level S2SAuthFilter."),
            ["S2SFederationController.GetAttachmentAsync"] = new("S2S-FILTER-COVERED", "Per-peer rate limiting enforced by class-level S2SAuthFilter."),
            ["S2SFederationController.GetGroupOpsAsync"] = new("S2S-FILTER-COVERED", "Per-peer rate limiting enforced by class-level S2SAuthFilter."),

        };

    public static readonly IReadOnlyDictionary<string, int> SensitiveGetAllowlistCaps =
        new Dictionary<string, int>(StringComparer.Ordinal)
        {
            ["S2S-FILTER-COVERED"] = 4,
        };

    // --- Helper: strict per-tracker-ID cap ratchet ---
    public static IReadOnlyList<string> CheckAllowlistCaps(
        IEnumerable<string> trackerIds,
        IReadOnlyDictionary<string, int> caps)
    {
        var counts = trackerIds
            .GroupBy(id => id, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);

        var issues = new List<string>();
        foreach (var (id, actual) in counts.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            if (!caps.TryGetValue(id, out var cap))
                issues.Add($"uncapped: {id} (actual={actual})");
            else if (actual > cap)
                issues.Add($"{id}: actual={actual} > cap={cap}");
            else if (actual < cap)
                issues.Add($"{id}: actual={actual} < cap={cap} (lower the cap)");
        }
        foreach (var (id, cap) in caps.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            if (!counts.ContainsKey(id))
                issues.Add($"{id}: cap={cap} has 0 entries (remove stale cap)");
        }
        return issues;
    }

    // --- (a) Body size limit value audit ---
    public static SizeValueAuditResult AuditSizeLimitValues(
        IEnumerable<Type> controllerTypes,
        long maxAllowedBytes = MaxAllowedDeclarativeBodyBytes)
    {
        var checkedLimits = new List<string>();
        var violations = new List<string>();

        foreach (var controller in controllerTypes.OrderBy(t => t.Name, StringComparer.Ordinal))
        {
            if (controller.IsAbstract || !typeof(ControllerBase).IsAssignableFrom(controller))
                continue;

            InspectSizeAttrs(controller.Name, controller.GetCustomAttributesData(), maxAllowedBytes, checkedLimits, violations);

            foreach (var method in controller.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                         .OrderBy(m => m.Name, StringComparer.Ordinal))
            {
                if (!method.GetCustomAttributes<HttpMethodAttribute>(inherit: true).Any())
                    continue;
                InspectSizeAttrs($"{controller.Name}.{method.Name}", method.GetCustomAttributesData(), maxAllowedBytes, checkedLimits, violations);
            }
        }

        return new SizeValueAuditResult(checkedLimits, violations);
    }

    private static void InspectSizeAttrs(
        string target,
        IList<CustomAttributeData> attrs,
        long maxAllowedBytes,
        List<string> checkedLimits,
        List<string> violations)
    {
        foreach (var attr in attrs)
        {
            var typeName = attr.AttributeType.Name;
            if (typeName != nameof(RequestSizeLimitAttribute) && typeName != "EnforceBodySizeLimitAttribute")
                continue;
            if (attr.ConstructorArguments.Count != 1 || attr.ConstructorArguments[0].Value is null)
            {
                violations.Add($"{target} [{typeName}]: missing numeric byte limit argument");
                continue;
            }
            var bytes = Convert.ToInt64(attr.ConstructorArguments[0].Value);
            checkedLimits.Add($"{target} [{typeName}({bytes})]");
            if (bytes <= 0 || bytes > maxAllowedBytes)
                violations.Add($"{target} [{typeName}({bytes})]: must be in 1..{maxAllowedBytes}");
        }
    }

    // --- (b) Rate-limit policy name audit ---
    public static IReadOnlyDictionary<string, object> ExtractRegisteredRateLimitPolicies(RateLimiterOptions options)
    {
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;
        object? raw = typeof(RateLimiterOptions).GetProperty("PolicyMap", flags)?.GetValue(options)
            ?? typeof(RateLimiterOptions).GetField("PolicyMap", flags)?.GetValue(options)
            ?? typeof(RateLimiterOptions).GetField("_policyMap", flags)?.GetValue(options)
            ?? typeof(RateLimiterOptions).GetProperty("UnboxedPolicyMap", flags)?.GetValue(options);

        var result = new Dictionary<string, object>(StringComparer.Ordinal);
        if (raw is System.Collections.IDictionary dict)
        {
            foreach (System.Collections.DictionaryEntry entry in dict)
            {
                if (entry.Key is string key && entry.Value is not null)
                    result[key] = entry.Value;
            }
            return result;
        }

        // Fail loudly with diagnostic member names if ASP.NET Core renames PolicyMap in a future version.
        var available = new List<string>();
        foreach (var prop in typeof(RateLimiterOptions).GetProperties(flags))
        {
            if (prop.GetIndexParameters().Length == 0)
                available.Add($"prop:{prop.Name}:{prop.PropertyType.Name}");
        }
        foreach (var field in typeof(RateLimiterOptions).GetFields(flags))
        {
            available.Add($"field:{field.Name}:{field.FieldType.Name}");
        }
        throw new InvalidOperationException(
            $"Could not locate RateLimiterOptions policy map. Members: {string.Join(", ", available)}");
    }

    public static IReadOnlyList<string> AuditRateLimitPolicyNames(
        IEnumerable<Type> controllerTypes,
        IReadOnlySet<string> registeredPolicies)
    {
        var violations = new List<string>();
        foreach (var controller in controllerTypes.OrderBy(t => t.Name, StringComparer.Ordinal))
        {
            if (controller.IsAbstract || !typeof(ControllerBase).IsAssignableFrom(controller))
                continue;

            foreach (var attr in controller.GetCustomAttributes<EnableRateLimitingAttribute>(inherit: true))
            {
                if (string.IsNullOrEmpty(attr.PolicyName) || !registeredPolicies.Contains(attr.PolicyName))
                    violations.Add($"{controller.Name}: unknown rate-limit policy '{attr.PolicyName}'");
            }

            foreach (var method in controller.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                         .OrderBy(m => m.Name, StringComparer.Ordinal))
            {
                if (!method.GetCustomAttributes<HttpMethodAttribute>(inherit: true).Any())
                    continue;
                foreach (var attr in method.GetCustomAttributes<EnableRateLimitingAttribute>(inherit: true))
                {
                    if (string.IsNullOrEmpty(attr.PolicyName) || !registeredPolicies.Contains(attr.PolicyName))
                        violations.Add($"{controller.Name}.{method.Name}: unknown rate-limit policy '{attr.PolicyName}'");
                }
            }
        }
        return violations;
    }

    // --- (c) Authentication audit ---
    private static bool HasS2SFilter(MemberInfo member) =>
        member.GetCustomAttributes<ServiceFilterAttribute>(inherit: true)
            .Any(f => f.ServiceType == typeof(S2SAuthFilter))
        || member.GetCustomAttributes<TypeFilterAttribute>(inherit: true)
            .Any(f => f.ImplementationType == typeof(S2SAuthFilter));

    public static AuthAuditResult AuditAuthentication(
        IEnumerable<Type> controllerTypes,
        AuthorizationPolicy? fallbackPolicy,
        IReadOnlyDictionary<string, AllowlistEntry> publicAllowlist)
    {
        var allActions = new List<string>();
        var requiresAllowlist = new Dictionary<string, string>(StringComparer.Ordinal);
        var hasFallback = fallbackPolicy is not null;

        foreach (var controller in controllerTypes.OrderBy(t => t.Name, StringComparer.Ordinal))
        {
            if (controller.IsAbstract || !typeof(ControllerBase).IsAssignableFrom(controller))
                continue;

            var classHasAuthorize = controller.GetCustomAttributes<AuthorizeAttribute>(inherit: true).Any();
            var classHasAllowAnon = controller.GetCustomAttributes<AllowAnonymousAttribute>(inherit: true).Any();
            var classHasS2S = HasS2SFilter(controller);

            foreach (var method in controller.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                         .OrderBy(m => m.Name, StringComparer.Ordinal))
            {
                if (!method.GetCustomAttributes<HttpMethodAttribute>(inherit: true).Any())
                    continue;

                var key = $"{controller.Name}.{method.Name}";
                allActions.Add(key);

                var methodHasAuthorize = method.GetCustomAttributes<AuthorizeAttribute>(inherit: true).Any();
                var methodHasAllowAnon = method.GetCustomAttributes<AllowAnonymousAttribute>(inherit: true).Any();
                var hasS2S = classHasS2S || HasS2SFilter(method);

                if (methodHasAllowAnon)
                {
                    requiresAllowlist[key] = classHasAuthorize
                        ? "[AllowAnonymous] overrides class [Authorize]"
                        : hasS2S
                            ? "[AllowAnonymous] with S2SAuthFilter"
                            : "[AllowAnonymous]";
                    continue;
                }
                if (classHasAllowAnon && !methodHasAuthorize)
                {
                    requiresAllowlist[key] = hasS2S
                        ? "class [AllowAnonymous] with S2SAuthFilter"
                        : "class [AllowAnonymous]";
                    continue;
                }
                if (!classHasAuthorize && !methodHasAuthorize && !hasFallback && !hasS2S)
                {
                    requiresAllowlist[key] = "missing [Authorize] and no FallbackPolicy configured";
                }
            }
        }

        var unexpected = requiresAllowlist
            .Where(kv => !publicAllowlist.ContainsKey(kv.Key))
            .Select(kv => $"{kv.Key}: {kv.Value}")
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToList();

        var stale = publicAllowlist.Keys
            .Where(k => !requiresAllowlist.ContainsKey(k))
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToList();

        return new AuthAuditResult(allActions, unexpected, stale);
    }

    // --- (d) Sensitive GET rate-limit audit ---
    /// <summary>
    /// Criteria for sensitive GET endpoints that must declare [EnableRateLimiting]:
    ///   1. Prekey bundle, device-list, or sealed-capability lookups
    ///   2. Account export (me/export)
    ///   3. Key Transparency endpoints (KtController GETs)
    ///   4. Attachment or history-blob downloads / metadata
    ///   5. Link-session status / cosign-request polling
    ///   6. User profile, recovery, username-availability, or search lookups
    ///   7. Pending message inbox fetch
    ///   8. Group membership list or membership op-chain lookups
    /// </summary>
    public static bool IsSensitiveGet(string controllerName, string actionName, IReadOnlyList<string> routeTemplates)
    {
        var route = string.Join(" ", routeTemplates).ToLowerInvariant();
        var action = actionName.ToLowerInvariant();

        if (controllerName == "KtController") return true;
        if (controllerName == "AttachmentsController" || controllerName == "HistoryBlobsController") return true;
        if (controllerName == "LinkSessionsController") return true;
        if (controllerName == "MessagesController") return true;
        if (controllerName == "UsersController") return true;
        if (controllerName == "AccountsController" && (route.Contains("export") || route.Contains("recovery") || route.Contains("username") || route.Contains("device-lists"))) return true;
        if (controllerName == "GroupsController" && (route.Contains("members") || route.Contains("membership"))) return true;
        if (route.Contains("prekey") || route.Contains("attachment") || route.Contains("export") || route.Contains("ops")) return true;
        if (action.Contains("prekey") || action.Contains("export") || action.Contains("attachment") || action.Contains("lookup")) return true;
        return false;
    }

    public static SensitiveGetAuditResult AuditSensitiveGets(
        IEnumerable<Type> controllerTypes,
        IReadOnlyDictionary<string, AllowlistEntry> allowlist)
    {
        var sensitiveGets = new List<string>();
        var unrated = new Dictionary<string, string>(StringComparer.Ordinal);

        foreach (var controller in controllerTypes.OrderBy(t => t.Name, StringComparer.Ordinal))
        {
            if (controller.IsAbstract || !typeof(ControllerBase).IsAssignableFrom(controller))
                continue;

            var classHasRateLimit = controller.GetCustomAttributes<EnableRateLimitingAttribute>(inherit: true).Any();
            var classHasDisableRateLimit = controller.GetCustomAttributes<DisableRateLimitingAttribute>(inherit: true).Any();

            foreach (var method in controller.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                         .OrderBy(m => m.Name, StringComparer.Ordinal))
            {
                var getAttrs = method.GetCustomAttributes<HttpGetAttribute>(inherit: true).ToList();
                if (getAttrs.Count == 0) continue;

                var templates = getAttrs.Select(a => a.Template ?? string.Empty).ToList();
                if (!IsSensitiveGet(controller.Name, method.Name, templates))
                    continue;

                var key = $"{controller.Name}.{method.Name}";
                sensitiveGets.Add(key);

                var methodHasRateLimit = method.GetCustomAttributes<EnableRateLimitingAttribute>(inherit: true).Any();
                var methodHasDisable = method.GetCustomAttributes<DisableRateLimitingAttribute>(inherit: true).Any();
                var effective = (methodHasRateLimit || (classHasRateLimit && !methodHasDisable))
                    && !(classHasDisableRateLimit && !methodHasRateLimit);

                if (!effective)
                    unrated[key] = "sensitive GET missing [EnableRateLimiting]";
            }
        }

        var unexpected = unrated
            .Where(kv => !allowlist.ContainsKey(kv.Key))
            .Select(kv => $"{kv.Key}: {kv.Value}")
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToList();

        var stale = allowlist.Keys
            .Where(k => !unrated.ContainsKey(k))
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToList();

        return new SensitiveGetAuditResult(sensitiveGets, unexpected, stale);
    }

    private static List<Type> GetRealControllers() =>
        typeof(Program).Assembly
            .GetExportedTypes()
            .Where(t => !t.IsAbstract && typeof(ControllerBase).IsAssignableFrom(t))
            .ToList();

    // --- Real repository tests ---

    [Fact]
    public void RealApiControllers_DeclarativeSizeLimits_AreAtMost2MiB_AndRuntimeDefaultsAreBounded()
    {
        var result = AuditSizeLimitValues(GetRealControllers());
        Assert.NotEmpty(result.CheckedLimits);
        Assert.Empty(result.Violations);

        // SEC-47 chunk-upload runtime limits derived from options defaults.
        var attOpts = new AttachmentOptions();
        var histOpts = new HistoryBlobOptions();
        Assert.Equal(4 * 1024 * 1024 + AttachmentOptions.GcmTagBytes + 65_536, attOpts.ChunkSizeBytes + AttachmentOptions.GcmTagBytes + 65_536);
        Assert.Equal(4 * 1024 * 1024 + 65_536, histOpts.ChunkSizeBytes + 65_536);

        // S2S and relay defaults stay <= 2 MiB.
        var fedOpts = new FederationOptions();
        Assert.True(fedOpts.EffectiveMaxS2SRequestBodyBytes <= MaxAllowedDeclarativeBodyBytes);
        Assert.True(fedOpts.Relay.EffectiveMaxRelayBodyBytes <= MaxAllowedDeclarativeBodyBytes);
    }

    [Fact]
    public async Task RealApi_GlobalMaxRequestBodySize_IsAtMost2MiB_AndRejectsOverLimitWith413()
    {
        var kestrelOpts = _factory.Services.GetRequiredService<IOptions<KestrelServerOptions>>().Value;
        Assert.NotNull(kestrelOpts.Limits.MaxRequestBodySize);
        Assert.InRange(kestrelOpts.Limits.MaxRequestBodySize!.Value, 1L, MaxAllowedDeclarativeBodyBytes);
        Assert.Equal(
            GlobalRequestBodySizeMiddleware.GlobalMaxRequestBodyBytes,
            kestrelOpts.Limits.MaxRequestBodySize.Value);

        using var client = _factory.CreateClient();
        var oversizedBytes = new byte[GlobalRequestBodySizeMiddleware.GlobalMaxRequestBodyBytes + 1];
        Array.Fill(oversizedBytes, (byte)'a');

        // 1. Declared Content-Length > 2 MiB on a GLOBAL-CAP-COVERED endpoint -> 413 before deserialization.
        using (var declaredContent = new ByteArrayContent(oversizedBytes))
        {
            declaredContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
            using var declaredRes = await client.PostAsync("/v1/auth/login", declaredContent);
            Assert.Equal(System.Net.HttpStatusCode.RequestEntityTooLarge, declaredRes.StatusCode);
        }

        // 2. Chunked (unknown Content-Length) > 2 MiB -> 413 before deserialization.
        using (var chunkedContent = new PushStreamOnlyContent(oversizedBytes))
        {
            chunkedContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
            using var chunkedRes = await client.PostAsync("/v1/auth/login", chunkedContent);
            Assert.Equal(System.Net.HttpStatusCode.RequestEntityTooLarge, chunkedRes.StatusCode);
        }

        // 3. Normal small request is NOT rejected with 413.
        using (var smallContent = new StringContent("{}", System.Text.Encoding.UTF8, "application/json"))
        {
            using var smallRes = await client.PostAsync("/v1/auth/login", smallContent);
            Assert.NotEqual(System.Net.HttpStatusCode.RequestEntityTooLarge, smallRes.StatusCode);
        }

        // 4. Chunk upload endpoint with [DisableRequestSizeLimit] bypasses the 2 MiB global middleware cap (gets 401, not 413).
        using (var chunkContent = new ByteArrayContent(oversizedBytes))
        {
            chunkContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/octet-stream");
            using var chunkRes = await client.PutAsync($"/v1/attachments/{Guid.NewGuid()}/chunks/0", chunkContent);
            Assert.NotEqual(System.Net.HttpStatusCode.RequestEntityTooLarge, chunkRes.StatusCode);
        }
    }

    private sealed class PushStreamOnlyContent : HttpContent
    {
        private readonly byte[] _data;
        public PushStreamOnlyContent(byte[] data) => _data = data;
        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
        protected override Task SerializeToStreamAsync(Stream stream, System.Net.TransportContext? context) =>
            stream.WriteAsync(_data).AsTask();
    }

    [Fact]
    public void RealApiControllers_EveryRateLimitPolicyName_ExistsInRealRateLimiterOptions()
    {
        var limiterOpts = _factory.Services.GetRequiredService<IOptions<RateLimiterOptions>>().Value;
        Assert.NotNull(limiterOpts.GlobalLimiter);
        Assert.NotNull(limiterOpts.OnRejected);
        var policies = ExtractRegisteredRateLimitPolicies(limiterOpts);
        Assert.True(policies.Count >= 32, $"Expected >= 32 registered rate-limit policies, got {policies.Count}");

        var violations = AuditRateLimitPolicyNames(GetRealControllers(), policies.Keys.ToHashSet(StringComparer.Ordinal));
        Assert.Empty(violations);
    }

    [Fact]
    public void RealApiControllers_RequireAuthentication_WithExactPublicAllowlistAndCaps()
    {
        var authOpts = _factory.Services.GetRequiredService<IOptions<AuthorizationOptions>>().Value;
        var result = AuditAuthentication(GetRealControllers(), authOpts.FallbackPolicy, PublicEndpointAllowlist);
        Assert.NotEmpty(result.AllActions);
        Assert.Empty(result.UnexpectedPublicOrUnauth);
        Assert.Empty(result.StaleAllowlistEntries);

        var capIssues = CheckAllowlistCaps(PublicEndpointAllowlist.Values.Select(v => v.TrackerId), PublicEndpointAllowlistCaps);
        Assert.Empty(capIssues);
    }

    [Fact]
    public void RealApiControllers_SensitiveGets_HaveRateLimiting_WithExactAllowlistAndCaps()
    {
        var result = AuditSensitiveGets(GetRealControllers(), SensitiveGetAllowlist);
        Assert.NotEmpty(result.SensitiveGets);
        Assert.Empty(result.UnexpectedUnrated);
        Assert.Empty(result.StaleAllowlistEntries);

        var capIssues = CheckAllowlistCaps(SensitiveGetAllowlist.Values.Select(v => v.TrackerId), SensitiveGetAllowlistCaps);
        Assert.Empty(capIssues);
    }

    // --- SEC-49 Option 2: deny-all FallbackPolicy & full EndpointDataSource audit ---

    public static readonly IReadOnlySet<string> UnmarkedEndpointAllowlist =
        new HashSet<string>(StringComparer.Ordinal);

    [Fact]
    public async Task RealApi_FallbackPolicy_IsDenyAll_EvenForAuthenticatedSessionUser()
    {
        var authOpts = _factory.Services.GetRequiredService<IOptions<AuthorizationOptions>>().Value;
        Assert.NotNull(authOpts.FallbackPolicy);

        using var scope = _factory.Services.CreateScope();
        var authz = scope.ServiceProvider.GetRequiredService<IAuthorizationService>();

        var anonymous = new ClaimsPrincipal(new ClaimsIdentity());
        var anonResult = await authz.AuthorizeAsync(anonymous, resource: null, authOpts.FallbackPolicy!);
        Assert.False(anonResult.Succeeded);

        var sessionUser = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim("sub", Guid.NewGuid().ToString()),
            new Claim("device_id", Guid.NewGuid().ToString()),
            new Claim("scope", AuthScopes.Session),
        ], authenticationType: "Bearer"));
        var userResult = await authz.AuthorizeAsync(sessionUser, resource: null, authOpts.FallbackPolicy!);
        Assert.False(userResult.Succeeded);
    }

    [Fact]
    public void RealApi_AllMappedEndpoints_HaveExplicitAuthMetadata()
    {
        var dataSource = _factory.Services.GetRequiredService<EndpointDataSource>();
        var endpoints = dataSource.Endpoints;
        Assert.NotEmpty(endpoints);

        var missing = new List<string>();
        var names = new List<string>();
        foreach (var ep in endpoints)
        {
            var display = ep.DisplayName ?? ep.ToString() ?? "<unnamed>";
            names.Add(display);

            var hasAuthorize = ep.Metadata.GetOrderedMetadata<IAuthorizeData>().Count > 0;
            var hasAllowAnon = ep.Metadata.GetMetadata<IAllowAnonymous>() is not null;
            if (!hasAuthorize && !hasAllowAnon && !UnmarkedEndpointAllowlist.Contains(display))
                missing.Add(display);
        }

        Assert.Empty(missing);
        Assert.Contains(names, n => n.Contains("/health", StringComparison.Ordinal));
        Assert.Contains(names, n => n.Contains("/ready", StringComparison.Ordinal));
        Assert.Contains(names, n => n.Contains("/metrics", StringComparison.Ordinal));
        Assert.Contains(names, n => n.Contains("/hubs/messages", StringComparison.Ordinal));
        Assert.Contains(names, n => n.Contains("/hubs/notify", StringComparison.Ordinal));
    }

    [Fact]
    public async Task RealApi_OpsAndHubEndpoints_KeepExpectedBehavior_UnderDenyAllFallback()
    {
        using var client = _factory.CreateClient();

        using (var health = await client.GetAsync("/health"))
            Assert.Equal(HttpStatusCode.OK, health.StatusCode);

        using (var ready = await client.GetAsync("/ready"))
        {
            Assert.NotEqual(HttpStatusCode.Unauthorized, ready.StatusCode);
            Assert.NotEqual(HttpStatusCode.Forbidden, ready.StatusCode);
        }

        using (var metricsOk = await client.GetAsync("/metrics"))
            Assert.Equal(HttpStatusCode.OK, metricsOk.StatusCode);

        using (var metricsFwd = new HttpRequestMessage(HttpMethod.Get, "/metrics"))
        {
            metricsFwd.Headers.TryAddWithoutValidation("X-Forwarded-For", "203.0.113.10");
            using var res = await client.SendAsync(metricsFwd);
            Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
        }

        client.DefaultRequestHeaders.Add(
            GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName,
            GdotChat.Tests.Integration.GdotChatWebApplicationFactory.CurrentClientVersion);

        using (var msgNeg = await client.PostAsync("/hubs/messages/negotiate?negotiateVersion=1", content: null))
            Assert.Equal(HttpStatusCode.Unauthorized, msgNeg.StatusCode);

        using (var notifyNeg = await client.PostAsync("/hubs/notify/negotiate?negotiateVersion=1", content: null))
            Assert.Equal(HttpStatusCode.Unauthorized, notifyNeg.StatusCode);
    }

        // --- Isolated synthetic fixture tests (positive & negative) ---

    [Fact]
    public void Fixture_SizeLimitValues_AllowsUpTo2MiB_AndFlagsOversizedOrZero()
    {
        var res = AuditSizeLimitValues([typeof(FixtureSizeGoodController), typeof(FixtureSizeBadController)]);
        Assert.Equal(2, res.CheckedLimits.Count(c => c.Contains("FixtureSizeGoodController")));
        Assert.Equal(3, res.Violations.Count);
        Assert.Contains(res.Violations, v => v.Contains("TooBigRequestLimit"));
        Assert.Contains(res.Violations, v => v.Contains("TooBigEnforceLimit"));
        Assert.Contains(res.Violations, v => v.Contains("ZeroLimit"));
    }

    [Fact]
    public void Fixture_RateLimitPolicyNames_AllowsRegistered_AndFlagsTypos()
    {
        var registered = new HashSet<string>(StringComparer.Ordinal) { "known-policy" };
        var violations = AuditRateLimitPolicyNames([typeof(FixtureRateGoodController), typeof(FixtureRateBadController)], registered);
        Assert.Single(violations);
        Assert.Contains("typo-policy", violations[0]);
    }

    [Fact]
    public void Fixture_Authentication_FlagsOverrideAllowAnon_AndUnannotatedWithoutFallback_AndStaleAllowlist()
    {
        var allowlist = new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            [$"{nameof(FixtureAuthGoodController)}.ProtectedGet"] = new("FIX", "Now protected."),
        };

        var noFallback = AuditAuthentication(
            [typeof(FixtureAuthGoodController), typeof(FixtureAuthBadController), typeof(FixtureAuthUnannotatedController)],
            fallbackPolicy: null,
            allowlist);
        Assert.Equal(2, noFallback.UnexpectedPublicOrUnauth.Count);
        Assert.Contains(noFallback.UnexpectedPublicOrUnauth, v => v.Contains("OverrideAnon") && v.Contains("overrides class [Authorize]"));
        Assert.Contains(noFallback.UnexpectedPublicOrUnauth, v => v.Contains("OpenGet") && v.Contains("missing [Authorize]"));
        Assert.Equal([$"{nameof(FixtureAuthGoodController)}.ProtectedGet"], noFallback.StaleAllowlistEntries);

        var withFallback = AuditAuthentication(
            [typeof(FixtureAuthUnannotatedController)],
            fallbackPolicy: new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build(),
            new Dictionary<string, AllowlistEntry>());
        Assert.Empty(withFallback.UnexpectedPublicOrUnauth);
    }

    [Fact]
    public void Fixture_SensitiveGets_FlagsUnratedSensitiveGet_AndStaleAllowlist()
    {
        var res = AuditSensitiveGets(
            [typeof(FixtureSensitiveUsersController)],
            new Dictionary<string, AllowlistEntry>
            {
                ["UsersController.Rated"] = new("FIX", "Now rated."),
            });
        Assert.Contains(res.UnexpectedUnrated, v => v.Contains("UnratedPrekey"));
        Assert.Equal(["UsersController.Rated"], res.StaleAllowlistEntries);
    }

    [Fact]
    public void Fixture_AllowlistCaps_EnforcesExactRatchet()
    {
        Assert.Empty(CheckAllowlistCaps(["SEC-1", "SEC-1"], new Dictionary<string, int> { ["SEC-1"] = 2 }));
        Assert.Contains(CheckAllowlistCaps(["SEC-1", "SEC-1", "SEC-1"], new Dictionary<string, int> { ["SEC-1"] = 2 }), i => i.Contains("actual=3 > cap=2"));
        Assert.Contains(CheckAllowlistCaps(["SEC-1"], new Dictionary<string, int> { ["SEC-1"] = 2 }), i => i.Contains("actual=1 < cap=2"));
        Assert.Contains(CheckAllowlistCaps(["SEC-NEW"], new Dictionary<string, int> { ["SEC-OLD"] = 1 }), i => i.Contains("uncapped: SEC-NEW"));
        Assert.Contains(CheckAllowlistCaps(["SEC-NEW"], new Dictionary<string, int> { ["SEC-OLD"] = 1 }), i => i.Contains("SEC-OLD: cap=1 has 0 entries"));
    }

    // --- Synthetic fixture types (never discovered in GdotChat.Api assembly) ---

    [AttributeUsage(AttributeTargets.Method | AttributeTargets.Class)]
    private sealed class EnforceBodySizeLimitAttribute : Attribute
    {
        public EnforceBodySizeLimitAttribute(long maxBytes) { MaxBytes = maxBytes; }
        public long MaxBytes { get; }
    }

    [ApiController]
    private sealed class FixtureSizeGoodController : ControllerBase
    {
        [HttpPost("ok1"), RequestSizeLimit(1_048_576)]
        public IActionResult Ok1() => Ok();

        [HttpPost("ok2"), EnforceBodySizeLimit(MaxAllowedDeclarativeBodyBytes)]
        public IActionResult Ok2() => Ok();
    }

    [ApiController]
    private sealed class FixtureSizeBadController : ControllerBase
    {
        [HttpPost("big1"), RequestSizeLimit(MaxAllowedDeclarativeBodyBytes + 1)]
        public IActionResult TooBigRequestLimit() => Ok();

        [HttpPost("big2"), EnforceBodySizeLimit(3_000_000)]
        public IActionResult TooBigEnforceLimit() => Ok();

        [HttpPost("zero"), RequestSizeLimit(0)]
        public IActionResult ZeroLimit() => Ok();
    }

    [ApiController]
    private sealed class FixtureRateGoodController : ControllerBase
    {
        [HttpPost("ok"), EnableRateLimiting("known-policy")]
        public IActionResult OkPost() => Ok();
    }

    [ApiController]
    private sealed class FixtureRateBadController : ControllerBase
    {
        [HttpPost("bad"), EnableRateLimiting("typo-policy")]
        public IActionResult BadPost() => Ok();
    }

    [Authorize]
    [ApiController]
    private sealed class FixtureAuthGoodController : ControllerBase
    {
        [HttpGet("ok")]
        public IActionResult ProtectedGet() => Ok();
    }

    [Authorize]
    [ApiController]
    private sealed class FixtureAuthBadController : ControllerBase
    {
        [AllowAnonymous]
        [HttpGet("override")]
        public IActionResult OverrideAnon() => Ok();

    }

    [ApiController]
    private sealed class FixtureAuthUnannotatedController : ControllerBase
    {
        [HttpGet("open")]
        public IActionResult OpenGet() => Ok();
    }

    [ApiController]
    private sealed class FixtureSensitiveUsersController : ControllerBase
    {
        [HttpGet("users/{id}/prekey-bundle")]
        public IActionResult UnratedPrekey() => Ok();
    }
}
