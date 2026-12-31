namespace GdotChat.Application.Interfaces;

public readonly record struct AnonymousDownloadLimitDecision(bool Allowed, int RetryAfterSeconds);

/// <summary>
/// Enforces per-token-hash and global rate limits for anonymous capability-token downloads
/// (profile photos and attachments), complementing ASP.NET Core per-IP endpoint policies.
/// </summary>
public interface IAnonymousDownloadRateLimiter
{
    AnonymousDownloadLimitDecision TryAcquireProfilePhoto(string tokenPartitionKey);
    AnonymousDownloadLimitDecision TryAcquireAttachmentChunk(string tokenPartitionKey);
}
