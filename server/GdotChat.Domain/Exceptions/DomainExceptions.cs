namespace GdotChat.Domain.Exceptions;

public class UsernameTakenException : Exception
{
    public UsernameTakenException() : base("Username is already taken") { }
}

public class PreKeysExhaustedException : Exception
{
    public PreKeysExhaustedException() : base("One-time pre-keys exhausted") { }
}

public class DeviceNotFoundException : Exception
{
    public DeviceNotFoundException() : base("Device not found") { }
}

public class ForbiddenDeviceException : Exception
{
    public ForbiddenDeviceException() : base("Device access forbidden") { }
}

public class UserNotFoundException : Exception
{
    public UserNotFoundException() : base("User not found") { }
}

public class InvalidCredentialsException : Exception
{
    public InvalidCredentialsException() : base("Invalid credentials") { }
}

public class EnvelopeNotFoundException : Exception
{
    public EnvelopeNotFoundException() : base("Envelope not found") { }
}

public class AttachmentNotFoundException : Exception
{
    public AttachmentNotFoundException() : base("Attachment not found") { }
}

public class AttachmentConflictException : Exception
{
    public AttachmentConflictException(string message) : base(message) { }
}

public class AttachmentTooLargeException : Exception
{
    public AttachmentTooLargeException() : base("Attachment exceeds the maximum allowed size") { }
}

public class InvalidAttachmentRequestException : Exception
{
    public InvalidAttachmentRequestException(string message) : base(message) { }
}

public class WeakPasswordException : Exception
{
    public WeakPasswordException(string message) : base(message) { }
}

public class RefreshTokenReuseException : Exception
{
    public RefreshTokenReuseException() : base("Refresh token reuse detected") { }
}

public class InvalidMessageRequestException : Exception
{
    public InvalidMessageRequestException(string message) : base(message) { }
}

public interface IRateLimitedException
{
    TimeSpan? RetryAfter { get; }
}

public class SessionResetRateLimitedException : Exception, IRateLimitedException
{
    public TimeSpan? RetryAfter { get; }
    public SessionResetRateLimitedException(TimeSpan? retryAfter = null) : base("Session reset rate limit exceeded")
        => RetryAfter = retryAfter;
}

public class InvalidSignedPreKeySignatureException : Exception
{
    public InvalidSignedPreKeySignatureException()
        : base("Signed pre-key signature is invalid") { }
}

public class DeviceLinkRateLimitedException : Exception, IRateLimitedException
{
    public TimeSpan? RetryAfter { get; }
    public DeviceLinkRateLimitedException(TimeSpan? retryAfter = null) : base("Too many device link or new-device login attempts.")
        => RetryAfter = retryAfter;
}

public class GroupNotFoundException : Exception
{
    public GroupNotFoundException() : base("Group not found") { }
}

public class GroupForbiddenException : Exception
{
    public GroupForbiddenException(string message = "Group action forbidden") : base(message) { }
}

public class GroupSyncConflictException : Exception
{
    public const string DefaultCode = "GROUP_SYNC_CONFLICT";
    public GroupSyncConflictException(string message = DefaultCode, Exception? innerException = null)
        : base(message, innerException) { }
}

public class GroupFullException : Exception
{
    public GroupFullException() : base("Group member limit reached") { }
}

public class NotGroupMemberException : Exception
{
    public NotGroupMemberException() : base("Not a current group member") { }
}

public class GroupAdminRequiredException : Exception
{
    public GroupAdminRequiredException() : base("Only group admins can perform this action") { }
}

/// <summary>Malformed or rule-breaking device list / account request (400).</summary>
public class InvalidDeviceListException : Exception
{
    public InvalidDeviceListException(string code, string detail) : base($"{code}: {detail}") => Code = code;
    public string Code { get; }
}

/// <summary>Rule that needs the MIK was attempted with a device key (403).</summary>
public class DeviceListForbiddenException : Exception
{
    public DeviceListForbiddenException(string code, string detail) : base($"{code}: {detail}") => Code = code;
    public string Code { get; }
}

/// <summary>Stale version, concurrent submission, or an id that already exists (409).</summary>
public class DeviceListConflictException : Exception
{
    public DeviceListConflictException(string code, string detail) : base($"{code}: {detail}") => Code = code;
    public string Code { get; }
}

public class KtNotFoundException : Exception
{
    public KtNotFoundException(string message) : base(message) { }
}

/// <summary>A pending (not yet activated) device tried to talk to someone (403).</summary>
public class DevicePendingException : Exception
{
    public DevicePendingException() : base("DEVICE_PENDING: this device is pending until it is activated") { }
}

/// <summary>Unknown, expired link session or wrong secret — indistinguishable on purpose (404).</summary>
public class LinkSessionNotFoundException : Exception
{
    public LinkSessionNotFoundException() : base("Link session not found or expired") { }
}

/// <summary>The link session was already used (approved twice, or its approval already read) (410).</summary>
public class LinkSessionGoneException : Exception
{
    public LinkSessionGoneException(string detail) : base(detail) { }
}

/// <summary>Wrong/missing delivery access key or unknown recipient on sealed send — indistinguishable (401).</summary>
public class SealedAccessDeniedException : Exception
{
    public SealedAccessDeniedException() : base("Sealed delivery access denied") { }
}

/// <summary>Per-recipient sealed delivery rate limit or pending inbox cap exceeded (429).</summary>
public class SealedRateLimitedException : Exception, IRateLimitedException
{
    public TimeSpan? RetryAfter { get; }
    public SealedRateLimitedException(string detail, TimeSpan? retryAfter = null) : base(detail)
        => RetryAfter = retryAfter;
}

/// <summary>Missing, invalid, expired, or already-used anonymous attachment upload token (401).</summary>
public class InvalidUploadTokenException : Exception
{
    public InvalidUploadTokenException() : base("Invalid or expired upload token") { }
}

/// <summary>SEC-26: pre-key upload violated per-request or per-device limits (400).</summary>
public class InvalidPreKeyUploadException : Exception
{
    public InvalidPreKeyUploadException(string message) : base(message) { }
}

/// <summary>SEC-38: raised when a recipient device's pending inbox quota is exceeded (HTTP 507).</summary>
public class RecipientInboxFullException : Exception
{
    public const string DefaultCode = "RECIPIENT_INBOX_FULL";

    public string ErrorCode { get; } = DefaultCode;

    public RecipientInboxFullException(string? detail = null)
        : base(string.IsNullOrWhiteSpace(detail) ? DefaultCode : $"{DefaultCode}: {detail}") { }
}
