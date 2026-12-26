using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;

namespace GdotChat.Infrastructure.Security;

public class JwtTokenService : IJwtTokenService
{
    private readonly JwtOptions _options;
    private readonly SigningCredentials _credentials;
    private readonly SecurityKey[] _validationKeys;

    public JwtTokenService(IOptions<JwtOptions> options)
    {
        _options = options.Value;
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(_options.SigningKey));
        _credentials = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);

        // SEC-20: signing always uses SigningKey; validation also accepts PreviousSigningKey during rotation.
        var previous = _options.PreviousSigningKey?.Trim();
        _validationKeys = !string.IsNullOrEmpty(previous) && !string.Equals(previous, _options.SigningKey, StringComparison.Ordinal)
            ? [key, new SymmetricSecurityKey(Encoding.UTF8.GetBytes(previous))]
            : [key];
    }

    public string CreateAccessToken(
        User user,
        Device device,
        IReadOnlyCollection<string>? scopes = null)
    {
        var effective = scopes is { Count: > 0 }
            ? scopes
            : AuthScopes.AllUserScopes;

        var claims = new[]
        {
            new Claim(JwtRegisteredClaimNames.Sub, user.Id.ToString()),
            new Claim(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString("N")),
            new Claim("device_id", device.Id.ToString()),
            new Claim(AuthScopes.ClaimType, AuthScopes.Format(effective)),
        };

        var token = new JwtSecurityToken(
            issuer: _options.Issuer,
            audience: _options.Audience,
            claims: claims,
            expires: GetAccessTokenExpiry().UtcDateTime,
            signingCredentials: _credentials);

        return new JwtSecurityTokenHandler().WriteToken(token);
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
        var handler = new JwtSecurityTokenHandler();
        var parameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = _options.Issuer,
            ValidateAudience = true,
            ValidAudience = _options.Audience,
            ValidateIssuerSigningKey = true,
            IssuerSigningKeys = _validationKeys,
            ValidateLifetime = true,
            ClockSkew = TimeSpan.FromMinutes(1),
        };

        return handler.ValidateToken(token, parameters, out _);
    }

    public DateTimeOffset GetAccessTokenExpiry() =>
        DateTimeOffset.UtcNow.AddMinutes(_options.AccessTokenMinutes);

    public string CreateNotifyToken(User user, Device device)
    {
        var claims = new[]
        {
            new Claim(JwtRegisteredClaimNames.Sub, user.Id.ToString()),
            new Claim(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString("N")),
            new Claim("device_id", device.Id.ToString()),
            new Claim(AuthScopes.ClaimType, AuthScopes.Notify),
        };

        var token = new JwtSecurityToken(
            issuer: _options.Issuer,
            audience: _options.Audience,
            claims: claims,
            expires: GetNotifyTokenExpiry().UtcDateTime,
            signingCredentials: _credentials);

        return new JwtSecurityTokenHandler().WriteToken(token);
    }

    public DateTimeOffset GetNotifyTokenExpiry() =>
        DateTimeOffset.UtcNow.AddDays(Math.Max(1, _options.NotifyTokenDays));
}
