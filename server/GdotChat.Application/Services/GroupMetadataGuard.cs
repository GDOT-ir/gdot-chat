using GdotChat.Domain.Exceptions;

namespace GdotChat.Application.Services;

/// <summary>
/// SEC-71 guardrail: group metadata/titles must travel end-to-end encrypted inside
/// client group_metadata control payloads and must never be stored on servers.
/// Rejects any non-null/non-empty EncryptedMetadataBase64 on create, proxy sync, and S2S sync.
/// </summary>
public static class GroupMetadataGuard
{
    public const string ErrorCode = "GROUP_METADATA_FORBIDDEN";
    public const string ErrorMessage =
        "Server-side group metadata is disabled; send group titles end-to-end encrypted.";

    public static bool IsEmpty(string? encryptedMetadataBase64) =>
        string.IsNullOrEmpty(encryptedMetadataBase64);

    public static void EnsureEmpty(string? encryptedMetadataBase64)
    {
        if (!IsEmpty(encryptedMetadataBase64))
            throw new InvalidMessageRequestException(ErrorMessage);
    }
}
