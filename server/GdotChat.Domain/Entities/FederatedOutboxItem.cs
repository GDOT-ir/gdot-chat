namespace GdotChat.Domain.Entities;

/// <summary>
/// Round 9: durable server-to-server delivery outbox with exponential backoff and dead-lettering.
/// </summary>
public class FederatedOutboxItem
{
    public Guid Id { get; set; }
    public string IdempotencyKey { get; set; } = null!;
    public string TargetServerDomain { get; set; } = null!;
    public string EndpointPath { get; set; } = null!;
    public string PayloadJson { get; set; } = null!;
    public int AttemptCount { get; set; }
    public DateTimeOffset NextAttemptAt { get; set; }
    /// <summary>"pending" | "delivered" | "dead_letter"</summary>
    public string Status { get; set; } = "pending";
    public string? LastError { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
}
