using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Application.Services;

namespace GdotChat.Application.Federation;

/// <summary>
/// SEC-78: shared inbound collection caps enforced across DTO model validation,
/// direct S2S endpoints, client federation proxy endpoints, and relayed inner dispatch.
/// </summary>
public static class FederationInboundCaps
{
    public const int MaxSyncMembers = GroupMembershipCodec.MaxMembers; // 256
    public const int MaxSyncOps = GroupMembershipAuthority.MaxOpsPageSize; // 200
    public const int MaxGroupEnvelopes = 1024;
    public const int MaxRouteAnnouncements = 256;
    public const int MaxPathDomains = FederationRelayOptions.AbsoluteMaxHopsCap + 1; // 6
    public const int MaxVisitedDomains = FederationRelayOptions.AbsoluteMaxHopsCap + 1; // 6

    public static (bool Ok, string? ErrorCode, string? Message) CheckSyncCaps(
        IReadOnlyList<FederatedGroupMemberRouteDto>? members,
        IReadOnlyList<FederatedGroupOpDto>? ops)
    {
        if (members is not null && members.Count > MaxSyncMembers)
            return (false, "TOO_MANY_MEMBERS", $"members exceeds maximum allowed count of {MaxSyncMembers}.");
        if (ops is not null && ops.Count > MaxSyncOps)
            return (false, "TOO_MANY_OPS", $"ops exceeds maximum allowed count of {MaxSyncOps}.");
        return (true, null, null);
    }

    public static (bool Ok, string? ErrorCode, string? Message) CheckMessageCaps<T>(
        IReadOnlyList<T>? envelopes)
    {
        if (envelopes is not null && envelopes.Count > MaxGroupEnvelopes)
            return (false, "TOO_MANY_ENVELOPES", $"envelopes exceeds maximum allowed count of {MaxGroupEnvelopes}.");
        return (true, null, null);
    }

    public static (bool Ok, string? ErrorCode, string? Message) CheckRouteAnnouncementCaps(
        IReadOnlyList<S2SRouteEntryDto>? routes)
    {
        if (routes is null) return (true, null, null);
        if (routes.Count > MaxRouteAnnouncements)
            return (false, "TOO_MANY_ROUTES", $"routes exceeds maximum allowed count of {MaxRouteAnnouncements}.");
        foreach (var route in routes)
        {
            if (route?.PathDomains is not null && route.PathDomains.Count > MaxPathDomains)
                return (false, "TOO_MANY_PATH_DOMAINS", $"pathDomains exceeds maximum allowed count of {MaxPathDomains}.");
        }
        return (true, null, null);
    }

    public static (bool Ok, string? ErrorCode, string? Message) CheckRelayOuterCaps(
        IReadOnlyList<string>? visitedDomains)
    {
        if (visitedDomains is not null && visitedDomains.Count > MaxVisitedDomains)
            return (false, "TOO_MANY_VISITED_DOMAINS", $"visitedDomains exceeds maximum allowed count of {MaxVisitedDomains}.");
        return (true, null, null);
    }
}
