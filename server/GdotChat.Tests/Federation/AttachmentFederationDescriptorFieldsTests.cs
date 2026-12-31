using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Infrastructure.Federation;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Federation;

/// <summary>
/// PERF-10 follow-up: POST /v1/attachments returns the uploader's serverDomain next to the
/// federationDownloadToken when federation is enabled, and omits it when federation is disabled.
/// Each test registers its own user and creates its own attachment.
/// </summary>
[Collection("Integration")]
public sealed class AttachmentFederationDescriptorFieldsTests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public AttachmentFederationDescriptorFieldsTests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private WebApplicationFactory<Program> CreateFactory(bool enabled, string domain)
    {
        var seed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", enabled ? "true" : "false");
            builder.UseSetting("Federation:ServerDomain", domain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", seed);
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
        });
    }

    private static async Task<(HttpClient Client, JsonElement Body)> CreateAttachmentAsync(WebApplicationFactory<Program> factory, bool group)
    {
        var client = factory.CreateClient();
        var reg = await client.RegisterAsync(TestData.CreateRegisterRequest($"fd_{Guid.NewGuid():N}"[..16]));
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", reg.AccessToken);
        object body = group
            ? new { groupId = Guid.NewGuid(), sizeBytes = 2048 }
            : new { recipientUserId = Guid.NewGuid(), sizeBytes = 2048, federated = true };
        client.DefaultRequestHeaders.TryAddWithoutValidation("X-Gdot-Download-Token-Hash", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        var resp = await client.PostAsJsonAsync("/v1/attachments", body);
        var json = await resp.Content.ReadAsStringAsync();
        Assert.True(resp.StatusCode == HttpStatusCode.Created, $"unexpected {(int)resp.StatusCode}: {json}");
        return (client, JsonDocument.Parse(json).RootElement.Clone());
    }

    [Fact]
    public async Task FederationEnabled_CreateReturnsServerDomain_AndVerifiableToken()
    {
        var domain = $"desc-{Guid.NewGuid():N}"[..18] + ".test";
        await using var factory = CreateFactory(enabled: true, domain: domain);
        var (_, body) = await CreateAttachmentAsync(factory, group: false);

        var created = body.Deserialize<CreateAttachmentResponse>(JsonOpts)!;
        Assert.Equal(domain, created.ServerDomain);
        Assert.False(string.IsNullOrWhiteSpace(created.FederationDownloadToken));

        var signer = factory.Services.GetRequiredService<IFederationSigner>();
        Assert.True(FederationAttachmentToken.Verify(signer, created.AttachmentId, created.FederationDownloadToken));
        Assert.False(FederationAttachmentToken.Verify(signer, Guid.NewGuid(), created.FederationDownloadToken));
    }

    [Fact]
    public async Task FederationDisabled_CreateOmitsServerDomain()
    {
        await using var factory = CreateFactory(enabled: false, domain: "disabled.test");
        var (_, body) = await CreateAttachmentAsync(factory, group: false);

        if (body.TryGetProperty("serverDomain", out var sd))
            Assert.Equal(JsonValueKind.Null, sd.ValueKind);
        var created = body.Deserialize<CreateAttachmentResponse>(JsonOpts)!;
        Assert.Null(created.ServerDomain);
    }
}
