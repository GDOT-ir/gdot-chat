using System.Reflection;
using GdotChat.Api.Controllers;
using GdotChat.Api.Security;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc.Routing;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-81: Fails if any cross-trust controller action (including DispatchRelayedInnerAsync inner routes)
/// lacks [TrustBoundaryContract] or declares a GuardTest that does not exist as a real [Fact]/[Theory].
/// </summary>
public sealed class TrustBoundaryContractGuardTests
{
    public sealed record RelayedInnerRoute(string Pattern, string HandlerMethod, string GuardTest);

    public static readonly Type[] CrossTrustControllers =
    [
        typeof(S2SFederationController),
        typeof(FederationProxyController),
        typeof(SealedSenderController),
        typeof(KtController),
        typeof(UpdatesController),
        typeof(WellKnownFederationController),
        typeof(ServerInfoController),
        typeof(AccountsController),
        typeof(LinkSessionsController),
    ];

    // Mirrors S2SFederationController.DispatchRelayedInnerAsync target paths.
    public static readonly RelayedInnerRoute[] RelayedInnerRoutes =
    [
        new("/v1/s2s/messages", "DeliverMessageCoreAsync", "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401"),
        new("/v1/s2s/relay/receipt", "HandleRelayReceiptCore", "Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401"),
        new("/v1/s2s/groups/{groupId}/messages", "DeliverGroupMessagesCoreAsync", "Sec75_RoguePeer_GroupMessagesEnforcesAccessKeyAndRecipientMembership_RelayedInner"),
        new("/v1/s2s/groups/{groupId}/sync", "SyncGroupCoreAsync", "Sec72_RoguePeer_CannotReanchorExistingGroupOrInjectMembers_RelayedInner"),
    ];

    private static HashSet<string> GetAllTestMethodNames(Assembly testAssembly) =>
        testAssembly.GetTypes()
            .SelectMany(t => t.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static))
            .Where(m => m.GetCustomAttribute<FactAttribute>() is not null || m.GetCustomAttribute<TheoryAttribute>() is not null)
            .Select(m => m.Name)
            .ToHashSet(StringComparer.Ordinal);

    public static List<string> ValidateControllers(IEnumerable<Type> controllers, HashSet<string> testNames)
    {
        var issues = new List<string>();
        foreach (var ctrl in controllers)
        {
            var actions = ctrl.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                .Where(m => m.GetCustomAttributes<HttpMethodAttribute>(inherit: false).Any())
                .ToList();
            foreach (var action in actions)
            {
                var attr = action.GetCustomAttribute<TrustBoundaryContractAttribute>(inherit: false);
                if (attr is null)
                {
                    issues.Add($"{ctrl.Name}.{action.Name} is missing [TrustBoundaryContract].");
                    continue;
                }
                if (string.IsNullOrWhiteSpace(attr.GuardTest))
                {
                    issues.Add($"{ctrl.Name}.{action.Name} [TrustBoundaryContract] is missing GuardTest.");
                }
                else if (!testNames.Contains(attr.GuardTest))
                {
                    issues.Add($"{ctrl.Name}.{action.Name} references missing GuardTest '{attr.GuardTest}'.");
                }
                if (attr.CallerAuthn == BoundaryCheck.PublicMetadata && string.IsNullOrWhiteSpace(attr.Reason))
                {
                    issues.Add($"{ctrl.Name}.{action.Name} PublicMetadata contract requires a non-empty Reason.");
                }
            }
        }
        return issues;
    }

    public static List<string> ValidateRelayedInnerRoutes(HashSet<string> testNames)
    {
        var issues = new List<string>();
        var ctrlType = typeof(S2SFederationController);
        foreach (var route in RelayedInnerRoutes)
        {
            var handler = ctrlType.GetMethod(route.HandlerMethod, BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.Instance);
            if (handler is null)
                issues.Add($"Relayed route {route.Pattern}: handler {route.HandlerMethod} not found.");
            if (!testNames.Contains(route.GuardTest))
                issues.Add($"Relayed route {route.Pattern}: GuardTest '{route.GuardTest}' not found.");
        }
        // Ensure DispatchRelayedInnerAsync itself still exists on S2SFederationController.
        var dispatch = ctrlType.GetMethod("DispatchRelayedInnerAsync", BindingFlags.NonPublic | BindingFlags.Instance);
        if (dispatch is null) issues.Add("S2SFederationController.DispatchRelayedInnerAsync not found.");
        return issues;
    }

    private sealed class SyntheticUndeclaredController
    {
        [Microsoft.AspNetCore.Mvc.HttpGet("x")] public void Missing() { }
        [Microsoft.AspNetCore.Mvc.HttpGet("y"), TrustBoundaryContract(GuardTest = "DoesNotExist_Test")] public void BadRef() { }
        [Microsoft.AspNetCore.Mvc.HttpGet("z"), TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_SelfTest_CatchesUndeclaredAndMissingGuardTests", Reason = "Synthetic metadata.")] public void Good() { }
    }

    [Fact]
    public void Sec81_SelfTest_CatchesUndeclaredAndMissingGuardTests()
    {
        var testNames = GetAllTestMethodNames(typeof(TrustBoundaryContractGuardTests).Assembly);
        var issues = ValidateControllers([typeof(SyntheticUndeclaredController)], testNames);
        Assert.Equal(2, issues.Count);
        Assert.Contains(issues, i => i.Contains("Missing"));
        Assert.Contains(issues, i => i.Contains("DoesNotExist_Test"));
    }

    [Fact]
    public void Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts()
    {
        var testNames = GetAllTestMethodNames(typeof(TrustBoundaryContractGuardTests).Assembly);
        var issues = ValidateControllers(CrossTrustControllers, testNames)
            .Concat(ValidateRelayedInnerRoutes(testNames))
            .ToList();
        Assert.True(issues.Count == 0, "SEC-81 contract violations:\n" + string.Join("\n", issues));
    }

    [Fact]
    public void Sec81_NoEndpointInContracts_HasUnmappedMissingKnownFinding()
    {
        // All SEC-72..78 findings are enforced; MissingKnownFinding is removed and permanently disallowed.
        Assert.DoesNotContain("MissingKnownFinding", Enum.GetNames<BoundaryCheck>());

        var invalid = new List<string>();
        foreach (var ctrl in CrossTrustControllers.Concat([typeof(GroupsController)]))
        {
            foreach (var m in ctrl.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly))
            {
                var attr = m.GetCustomAttribute<TrustBoundaryContractAttribute>(inherit: false);
                if (attr is null) continue;
                var checks = new (string Name, BoundaryCheck Value)[]
                {
                    ("CallerAuthn", attr.CallerAuthn),
                    ("GroupMembership", attr.GroupMembership),
                    ("HomeServerBinding", attr.HomeServerBinding),
                    ("SignatureVerification", attr.SignatureVerification),
                    ("CountCaps", attr.CountCaps),
                    ("AccessKey", attr.AccessKey),
                };
                foreach (var (name, val) in checks)
                {
                    if (!Enum.IsDefined(val))
                        invalid.Add($"{ctrl.Name}.{m.Name}.{name} has undefined BoundaryCheck value {(int)val}");
                }
            }
        }
        Assert.True(invalid.Count == 0, "Invalid BoundaryCheck values:\n" + string.Join("\n", invalid));
    }
}
