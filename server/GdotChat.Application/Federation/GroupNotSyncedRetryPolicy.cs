using System.Text.Json;

namespace GdotChat.Application.Federation;

/// <summary>
/// SEC-90 Option B: shared retry classifier and backoff helpers for exact HTTP 403 GROUP_NOT_SYNCED
/// responses from federated group message delivery. All other 403 responses remain non-retryable.
/// </summary>
public static class GroupNotSyncedRetryPolicy
{
    public const string ErrorCode = "GROUP_NOT_SYNCED";

    private const string GroupsPrefix = "/v1/s2s/groups/";
    private const string MessagesSuffix = "/messages";

    /// <summary>
    /// Returns true strictly when statusCode is 403 and responseBody is a JSON object whose string
    /// "error" property equals "GROUP_NOT_SYNCED" (ordinal exact match). Nothing broader matches.
    /// </summary>
    public static bool IsExactGroupNotSynced(int statusCode, string? responseBody)
    {
        if (statusCode != 403 || string.IsNullOrWhiteSpace(responseBody))
            return false;

        try
        {
            using var doc = JsonDocument.Parse(responseBody);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
                return false;

            if (!doc.RootElement.TryGetProperty("error", out var errorProp) ||
                errorProp.ValueKind != JsonValueKind.String)
                return false;

            return string.Equals(errorProp.GetString(), ErrorCode, StringComparison.Ordinal);
        }
        catch (JsonException)
        {
            return false;
        }
    }

    /// <summary>
    /// Extracts the group ID from an exact /v1/s2s/groups/{groupId}/messages endpoint path.
    /// </summary>
    public static bool TryExtractGroupIdFromMessagesPath(string? endpointPath, out Guid groupId)
    {
        groupId = Guid.Empty;
        if (string.IsNullOrEmpty(endpointPath))
            return false;

        if (!endpointPath.StartsWith(GroupsPrefix, StringComparison.Ordinal) ||
            !endpointPath.EndsWith(MessagesSuffix, StringComparison.Ordinal))
            return false;

        var idLength = endpointPath.Length - GroupsPrefix.Length - MessagesSuffix.Length;
        if (idLength != 36)
            return false;

        return Guid.TryParseExact(endpointPath.AsSpan(GroupsPrefix.Length, 36), "D", out groupId);
    }

    /// <summary>
    /// Exponential backoff matching FederatedOutboxWorker: 5s, 10s, 20s, ... capped at 3600s.
    /// </summary>
    public static TimeSpan ComputeBackoff(int attempts)
    {
        var exp = Math.Min(Math.Max(0, attempts - 1), 10);
        return TimeSpan.FromSeconds(Math.Min(3600, 5 * (1 << exp)));
    }
}
