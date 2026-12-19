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
    /// <summary>"pending" | "processing" | "delivered" | "dead_letter"</summary>
    public string Status { get; set; } = "pending";
    public string? LastError { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
    /// <summary>PERF-03: lease expiry while <see cref="Status"/> is "processing"; expired leases are reclaimed by any replica.</summary>
    public DateTimeOffset? LockedUntil { get; set; }
    /// <summary>PERF-03: set when the item reaches "delivered" or "dead_letter"; drives retention purge.</summary>
    public DateTimeOffset? CompletedAt { get; set; }
}
