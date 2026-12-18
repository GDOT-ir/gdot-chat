namespace GdotChat.Application.DTOs;

public record SignedPreKeyDto(int KeyId, string PublicKeyBase64, string SignatureBase64);

public record OneTimePreKeyDto(int KeyId, string PublicKeyBase64);

public record KyberPreKeyDto(int KeyId, string PublicKeyBase64, string SignatureBase64, bool IsLastResort = false);

public record UploadPreKeysRequest(
    SignedPreKeyDto SignedPreKey,
    IReadOnlyList<OneTimePreKeyDto> OneTimePreKeys,
    KyberPreKeyDto? LastResortKyberPreKey = null,
    IReadOnlyList<KyberPreKeyDto>? OneTimeKyberPreKeys = null);

public record PreKeyBundleDto(
    Guid UserId,
    Guid DeviceId,
    int RegistrationId,
    string IdentityKeyPublicBase64,
    SignedPreKeyDto SignedPreKey,
    OneTimePreKeyDto? OneTimePreKey,
    KyberPreKeyDto? KyberPreKey = null);

public record DeviceSummaryDto(Guid DeviceId, string Name, int RegistrationId);
