namespace GdotChat.Domain.Entities;

/// <summary>
/// Round 9: maps federated group membership routes across participating servers (used in Phase 9b).
/// </summary>
public class FederatedGroupRoute
{
    public Guid Id { get; set; }
    public Guid GroupId { get; set; }
    public string HomeServerDomain { get; set; } = null!;
    public Guid RemoteUserId { get; set; }
    public string RemoteServerDomain { get; set; } = null!;
    public string Role { get; set; } = "member";
    public DateTimeOffset JoinedAt { get; set; }
    public DateTimeOffset? LeftAt { get; set; }
}
