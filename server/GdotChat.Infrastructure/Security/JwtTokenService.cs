using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace GdotChat.Infrastructure.Security;

public class JwtTokenService : IJwtTokenService
{
    private readonly JwtOptions _options;
    private readonly SigningCredentials _credentials;
    private readonly TokenValidationParameters _validationParameters;
    // PERF-35: JsonWebTokenHandler is thread-safe and reusable across requests.
    // MapInboundClaims = true preserves identical claim mapping to JwtSecurityTokenHandler.
    private readonly JsonWebTokenHandler _handler = new() { MapInboundClaims = true };

    public JwtTokenService(IOptions<JwtOptions> options)
    {
        _options = options.Value;
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(_options.SigningKey));
        _credentials = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);

        // SEC-20: signing always uses SigningKey; validation also accepts PreviousSigningKey during rotation.
        var previous = _options.PreviousSigningKey?.Trim();
        SecurityKey[] validationKeys = !string.IsNullOrEmpty(previous) && !string.Equals(previous, _options.SigningKey, StringComparison.Ordinal)
            ? [key, new SymmetricSecurityKey(Encoding.UTF8.GetBytes(previous))]
            : [key];

        _validationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = _options.Issuer,
            ValidateAudience = true,
            ValidAudience = _options.Audience,
            ValidateIssuerSigningKey = true,
            IssuerSigningKeys = validationKeys,
            ValidateLifetime = true,
            ClockSkew = TimeSpan.FromMinutes(1),
        };
    }

    public string CreateAccessToken(
        User user,
        Device device,
        IReadOnlyCollection<string>? scopes = null)
    {
        var effective = scopes is { Count: > 0 }
            ? scopes
            : AuthScopes.AllUserScopes;

        return _handler.CreateToken(new SecurityTokenDescriptor
        {
            Issuer = _options.Issuer,
            Audience = _options.Audience,
            Expires = GetAccessTokenExpiry().UtcDateTime,
            SigningCredentials = _credentials,
            Claims = new Dictionary<string, object>
            {
                [JwtRegisteredClaimNames.Sub] = user.Id.ToString(),
                [JwtRegisteredClaimNames.Jti] = Guid.NewGuid().ToString("N"),
                ["device_id"] = device.Id.ToString(),
                [AuthScopes.ClaimType] = AuthScopes.Format(effective),
            },
        });
    }

    public string CreateRefreshTokenPlaintext() =>
        Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

    public string HashRefreshToken(string plaintext)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(plaintext));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    public ClaimsPrincipal ValidateAccessToken(string token)
    {
        // Symmetric HMAC validation performs no async I/O; ValidateTokenAsync completes synchronously.
        var result = _handler.ValidateTokenAsync(token, _validationParameters).GetAwaiter().GetResult();
        if (!result.IsValid)
        {
            throw result.Exception ?? new SecurityTokenException("Token validation failed.");
        }
        return new ClaimsPrincipal(result.ClaimsIdentity);
    }

    public DateTimeOffset GetAccessTokenExpiry() =>
        DateTimeOffset.UtcNow.AddMinutes(_options.AccessTokenMinutes);

    public string CreateNotifyToken(User user, Device device)
    {
        return _handler.CreateToken(new SecurityTokenDescriptor
        {
            Issuer = _options.Issuer,
            Audience = _options.Audience,
            Expires = GetNotifyTokenExpiry().UtcDateTime,
            SigningCredentials = _credentials,
            Claims = new Dictionary<string, object>
            {
                [JwtRegisteredClaimNames.Sub] = user.Id.ToString(),
                [JwtRegisteredClaimNames.Jti] = Guid.NewGuid().ToString("N"),
                ["device_id"] = device.Id.ToString(),
                [AuthScopes.ClaimType] = AuthScopes.Notify,
            },
        });
    }

    public DateTimeOffset GetNotifyTokenExpiry() =>
        DateTimeOffset.UtcNow.AddDays(Math.Max(1, _options.NotifyTokenDays));
}
