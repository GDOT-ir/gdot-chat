using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Security;

public sealed class RefreshSuccessorProtector : IRefreshSuccessorProtector
{
    public const int MinKeyLength = 32;
    public const string HkdfInfoLabel = "gdot/refresh-successor/v1";
    private static readonly byte[] HkdfSalt = Encoding.UTF8.GetBytes("gdot-chat/refresh-successor/salt/v1");
    private static readonly byte[] HkdfInfo = Encoding.UTF8.GetBytes(HkdfInfoLabel);

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    private readonly byte[] _key;
    /// <summary>SEC-20: previous-key-derived key, used only to decrypt payloads stored before a signing-key rotation when no dedicated RefreshProtectorKey is configured.</summary>
    private readonly byte[]? _previousKey;

    public RefreshSuccessorProtector(IOptions<JwtOptions> jwtOptions)
    {
        var opts = jwtOptions.Value;
        var dedicated = opts.RefreshProtectorKey?.Trim();
        if (!string.IsNullOrEmpty(dedicated))
        {
            if (dedicated.Length < MinKeyLength)
                throw new InvalidOperationException($"Jwt:RefreshProtectorKey must be at least {MinKeyLength} characters.");
            _key = DeriveKey(dedicated);
            _previousKey = null;
            return;
        }

        var material = opts.SigningKey
            ?? throw new InvalidOperationException("Jwt:SigningKey is required for refresh successor protection.");
        if (material.Length < MinKeyLength)
            throw new InvalidOperationException($"Jwt:SigningKey must be at least {MinKeyLength} characters.");
        _key = DeriveKey(material);

        var previous = opts.PreviousSigningKey?.Trim();
        _previousKey = !string.IsNullOrEmpty(previous) && !string.Equals(previous, material, StringComparison.Ordinal)
            ? DeriveKey(previous)
            : null;
    }

    /// <summary>
    /// SEC-64: derives a 256-bit AES-GCM key via HKDF-SHA256 with fixed salt and domain-separation info label.
    /// </summary>
    public static byte[] DeriveKey(string material) =>
        DeriveKeyWithInfo(material, HkdfInfoLabel);

    public static byte[] DeriveKeyWithInfo(string material, string infoLabel) =>
        HKDF.DeriveKey(
            HashAlgorithmName.SHA256,
            Encoding.UTF8.GetBytes(material),
            outputLength: 32,
            salt: HkdfSalt,
            info: Encoding.UTF8.GetBytes(infoLabel));

    public string Protect(AuthResultDto result)
    {
        var payload = JsonSerializer.Serialize(result, JsonOptions);
        var plain = Encoding.UTF8.GetBytes(payload);
        var nonce = RandomNumberGenerator.GetBytes(12);
        var cipher = new byte[plain.Length];
        var tag = new byte[16];
        using var aes = new AesGcm(_key, 16);
        aes.Encrypt(nonce, plain, cipher, tag);

        var packed = new byte[nonce.Length + tag.Length + cipher.Length];
        Buffer.BlockCopy(nonce, 0, packed, 0, nonce.Length);
        Buffer.BlockCopy(tag, 0, packed, nonce.Length, tag.Length);
        Buffer.BlockCopy(cipher, 0, packed, nonce.Length + tag.Length, cipher.Length);
        return Convert.ToBase64String(packed);
    }

    public AuthResultDto Unprotect(string ciphertext)
    {
        var packed = Convert.FromBase64String(ciphertext);
        if (packed.Length < 12 + 16 + 1)
            throw new CryptographicException("Corrupt successor payload.");

        var nonce = packed.AsSpan(0, 12);
        var tag = packed.AsSpan(12, 16);
        var cipher = packed.AsSpan(28);
        var plain = new byte[cipher.Length];
        try
        {
            using var aes = new AesGcm(_key, 16);
            aes.Decrypt(nonce, cipher, tag, plain);
        }
        catch (AuthenticationTagMismatchException) when (_previousKey is not null)
        {
            // SEC-20: payload protected before the JWT signing key rotation; try the grace-period key.
            CryptographicOperations.ZeroMemory(plain);
            using var previousAes = new AesGcm(_previousKey, 16);
            previousAes.Decrypt(nonce, cipher, tag, plain);
        }
        var json = Encoding.UTF8.GetString(plain);
        return JsonSerializer.Deserialize<AuthResultDto>(json, JsonOptions)
            ?? throw new CryptographicException("Corrupt successor payload.");
    }
}
