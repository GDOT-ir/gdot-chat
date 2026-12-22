namespace GdotChat.Application.DTOs;

public record RefreshRequest(string RefreshToken);

public record AuthResultDto(
    string AccessToken,
    string RefreshToken,
    Guid UserId,
    Guid DeviceId,
    DateTimeOffset AccessTokenExpiresAt,
    string? NotifyToken = null,
    DateTimeOffset? NotifyTokenExpiresAt = null);

/// <summary>Narrow-scope background wake token (scope: notify only).</summary>
public record NotifyTokenDto(string NotifyToken, DateTimeOffset ExpiresAt);

/// <summary>Phase 1 step 6: ask for a login challenge for one device.</summary>
public record CreateChallengeRequest(Guid DeviceId);

public record LoginChallengeDto(Guid ChallengeId, string NonceBase64, long IssuedAtMs, long ExpiresAtMs, string Origin);

/// <summary>Both signatures are over LoginChallengeMessage.Build(nonce, deviceId, origin, issuedAtMs).</summary>
public record VerifyChallengeRequest(
    Guid ChallengeId,
    Guid DeviceId,
    string NonceBase64,
    string IdentitySignatureBase64,
    string DskSignatureBase64);
