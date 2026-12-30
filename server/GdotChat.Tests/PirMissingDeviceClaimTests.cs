using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Claims;
using System.Text;
using GdotChat.Application.Security;
using Microsoft.IdentityModel.Tokens;
using Xunit;

namespace GdotChat.Tests;

public sealed partial class PirStatusApiTests
{
    [Theory]
    [InlineData(null, null)]
    [InlineData("did", "legacy")]
    [InlineData("device_id", "not-a-guid")]
    [InlineData("device_id", "00000000-0000-0000-0000-000000000000")]
    public async Task SessionKeyEndpoints_WithoutValidDeviceClaim_Reject401AndNeverUseSharedKey(string? claimType, string? claimValue)
    {
        var (app, client, sidecar) = await CreateTestHostAsync();
        await using var disposeApp = app;
        var userId = Guid.NewGuid();
        var sharedId = $"{userId:N}:default";
        sidecar.RegisteredSessions.Add(sharedId);

        var claims = new List<Claim>
        {
            new(ClaimTypes.NameIdentifier, userId.ToString()),
            new("sub", userId.ToString()),
            new("scope", AuthScopes.Session),
        };
        if (claimType is not null)
            claims.Add(new Claim(claimType, claimValue == "legacy" ? Guid.NewGuid().ToString() : claimValue!));
        var creds = new SigningCredentials(new SymmetricSecurityKey(Encoding.UTF8.GetBytes(TestSigningKey)), SecurityAlgorithms.HmacSha256);
        var token = new JwtSecurityToken(claims: claims, expires: DateTime.UtcNow.AddMinutes(5), signingCredentials: creds);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", new JwtSecurityTokenHandler().WriteToken(token));

        using var put = await client.PutAsync("/v1/status/session-key", new ByteArrayContent(new byte[64]));
        using var query = await client.PostAsync("/v1/status/query", new ByteArrayContent(new byte[16]));
        using var del = await client.DeleteAsync("/v1/status/session-key");

        Assert.Equal(HttpStatusCode.Unauthorized, put.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, query.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, del.StatusCode);
        Assert.Equal(new[] { sharedId }, sidecar.RegisteredSessions.ToArray());
    }
}

