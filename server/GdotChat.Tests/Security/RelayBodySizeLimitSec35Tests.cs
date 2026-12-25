using System.Net;
using System.Net.Http.Headers;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Api.Controllers;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-35 regression tests: S2S federation relay enforces its 1 MiB body limit declaratively
/// via [RequestSizeLimit]/[EnforceBodySizeLimit] and early inside S2SAuthFilter before full
/// body read or [FromBody] deserialization (including chunked requests with no Content-Length).
/// </summary>
[Collection("Integration")]
public sealed class RelayBodySizeLimitSec35Tests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public RelayBodySizeLimitSec35Tests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class PeerIdentity : IDisposable
    {
        public string Domain { get; }
        public byte[] Seed { get; }
        public Ed25519FederationSigner Signer { get; }
        public X25519FederationRelayEncryptionKey RelayKey { get; }
        public string SeedBase64 => Convert.ToBase64String(Seed);
        public string PubSign => Convert.ToBase64String(Signer.PublicKey);
        public string PubEnc => Convert.ToBase64String(RelayKey.PublicKey);

        public PeerIdentity(string domain)
        {
            Domain = domain;
            Seed = RandomNumberGenerator.GetBytes(32);
            Signer = new Ed25519FederationSigner(Seed);
            RelayKey = X25519FederationRelayEncryptionKey.FromEd25519Seed(Seed);
        }

        public void Dispose()
        {
            Signer.Dispose();
            RelayKey.Dispose();
        }
    }

    private WebApplicationFactory<Program> CreateServer(PeerIdentity self, PeerIdentity sender, int? maxRelayBodyBytes = null)
    {
        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", self.Domain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", self.SeedBase64);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            builder.UseSetting("Federation:Relay:Enabled", "true");
            if (maxRelayBodyBytes.HasValue)
                builder.UseSetting("Federation:Relay:MaxRelayBodyBytes", maxRelayBodyBytes.Value.ToString());
            builder.UseSetting("Federation:Peers:0:Domain", sender.Domain);
            builder.UseSetting("Federation:Peers:0:BaseUrl", $"https://{sender.Domain}");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", sender.PubSign);
            builder.UseSetting("Federation:Peers:0:AllowRelayTransit", "true");
            builder.UseSetting("Federation:Peers:0:Enabled", "true");
        });
    }

    private static HttpRequestMessage SignedRawPost(
        PeerIdentity sender,
        string destDomain,
        byte[] bodyBytes,
        bool chunked)
    {
        var signed = S2SRequestSigner.Sign(sender.Signer, "POST", "/v1/s2s/relay", bodyBytes, sender.Domain, destDomain);

        HttpContent content = chunked
            ? new StreamContent(new NonSeekableMemoryStream(bodyBytes))
            : new ByteArrayContent(bodyBytes);
        content.Headers.ContentType = new MediaTypeHeaderValue("application/json");

        var req = new HttpRequestMessage(HttpMethod.Post, "/v1/s2s/relay") { Content = content };
        if (chunked)
            req.Headers.TransferEncodingChunked = true;
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        return req;
    }

    private sealed class NonSeekableMemoryStream : Stream
    {
        private readonly MemoryStream _inner;
        public NonSeekableMemoryStream(byte[] data) => _inner = new MemoryStream(data);
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => _inner.Read(buffer, offset, Math.Min(count, 16 * 1024));
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            _inner.ReadAsync(buffer, offset, Math.Min(count, 16 * 1024), cancellationToken);
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            _inner.ReadAsync(buffer.Length > 16 * 1024 ? buffer[..(16 * 1024)] : buffer, cancellationToken);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    [Fact]
    public void RelayEnvelopeAsync_HasDeclarative1MiBSizeLimits()
    {
        var method = typeof(S2SFederationController).GetMethod(nameof(S2SFederationController.RelayEnvelopeAsync));
        Assert.NotNull(method);

        var reqSizeAttr = method!.GetCustomAttribute<RequestSizeLimitAttribute>();
        var enforceAttr = method.GetCustomAttribute<EnforceBodySizeLimitAttribute>();

        Assert.NotNull(reqSizeAttr);
        Assert.NotNull(enforceAttr);
        Assert.Equal(FederationRelayOptions.DefaultMaxRelayBodyBytes, enforceAttr!.MaxBytes);
        Assert.Equal(1, enforceAttr.Order);

        var reqSizeData = method.GetCustomAttributesData()
            .Single(a => a.AttributeType == typeof(RequestSizeLimitAttribute));
        Assert.Equal(FederationRelayOptions.DefaultMaxRelayBodyBytes, Convert.ToInt64(reqSizeData.ConstructorArguments[0].Value));
    }

    [Fact]
    public async Task RelayEndpoint_RejectsDeclaredOver1MiB_With413BeforeDeserialization()
    {
        using var sender = new PeerIdentity("a-decl.sec35.test");
        using var dest = new PeerIdentity("b-decl.sec35.test");
        using var factory = CreateServer(dest, sender);
        var client = factory.CreateClient();

        // Intentionally invalid JSON > 1 MiB: if deserialization ran we would get 400, not 413.
        var body = Encoding.UTF8.GetBytes("{" + new string('x', FederationRelayOptions.DefaultMaxRelayBodyBytes + 128));
        var resp = await client.SendAsync(SignedRawPost(sender, dest.Domain, body, chunked: false));

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, resp.StatusCode);
        var json = await resp.Content.ReadAsStringAsync();
        Assert.Contains(S2SAuthFilter.BodyTooLargeErrorCode, json);
        Assert.Contains(FederationRelayOptions.DefaultMaxRelayBodyBytes.ToString(), json);
    }

    [Fact]
    public async Task RelayEndpoint_RejectsChunkedOver1MiB_With413BeforeDeserialization()
    {
        using var sender = new PeerIdentity("a-chk.sec35.test");
        using var dest = new PeerIdentity("b-chk.sec35.test");
        using var factory = CreateServer(dest, sender);
        var client = factory.CreateClient();

        var body = Encoding.UTF8.GetBytes("{" + new string('y', FederationRelayOptions.DefaultMaxRelayBodyBytes + 128));
        var resp = await client.SendAsync(SignedRawPost(sender, dest.Domain, body, chunked: true));

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, resp.StatusCode);
        var json = await resp.Content.ReadAsStringAsync();
        Assert.Contains(S2SAuthFilter.BodyTooLargeErrorCode, json);
        Assert.Contains(FederationRelayOptions.DefaultMaxRelayBodyBytes.ToString(), json);
    }

    [Fact]
    public async Task RelayEndpoint_HonorsTighterConfiguredMaxRelayBodyBytes_EarlyWith413()
    {
        const int customCap = 8192;
        using var sender = new PeerIdentity("a-tight.sec35.test");
        using var dest = new PeerIdentity("b-tight.sec35.test");
        using var factory = CreateServer(dest, sender, maxRelayBodyBytes: customCap);
        var client = factory.CreateClient();

        var body = Encoding.UTF8.GetBytes("{" + new string('z', customCap + 256));
        var resp = await client.SendAsync(SignedRawPost(sender, dest.Domain, body, chunked: true));

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, resp.StatusCode);
        var json = await resp.Content.ReadAsStringAsync();
        Assert.Contains(S2SAuthFilter.BodyTooLargeErrorCode, json);
        Assert.Contains(customCap.ToString(), json);
    }

    [Fact]
    public async Task RelayEndpoint_UnauthenticatedOversizedPost_FailsAuthWithoutBodySizeOracle()
    {
        using var sender = new PeerIdentity("a-unauth.sec35.test");
        using var dest = new PeerIdentity("b-unauth.sec35.test");
        using var factory = CreateServer(dest, sender);
        var client = factory.CreateClient();

        var body = new byte[FederationRelayOptions.DefaultMaxRelayBodyBytes + 256];
        var req = new HttpRequestMessage(HttpMethod.Post, "/v1/s2s/relay")
        {
            Content = new ByteArrayContent(body),
        };
        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        var resp = await client.SendAsync(req);

        Assert.True(resp.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden,
            $"Expected 401/403 for unauthenticated request, got {resp.StatusCode}");
    }

    [Fact]
    public async Task RelayEndpoint_ValidSignedRelayUnder1MiB_StillDelivers()
    {
        using var sender = new PeerIdentity("a-ok.sec35.test");
        using var dest = new PeerIdentity("b-ok.sec35.test");
        using var factory = CreateServer(dest, sender);
        var client = factory.CreateClient();

        Guid userId = Guid.NewGuid();
        Guid deviceId = Guid.NewGuid();
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.Users.Add(new User
            {
                Id = userId,
                Username = "sec35_" + Guid.NewGuid().ToString("N")[..12],
                CreatedAt = DateTimeOffset.UtcNow,
            });
            db.Devices.Add(new Device
            {
                Id = deviceId,
                UserId = userId,
                Name = "phone",
                RegistrationId = Random.Shared.Next(1, 16000),
                IdentityKeyPublic = RandomNumberGenerator.GetBytes(33),
                AllowUnidentifiedFromAnyone = true,
                SealedSenderSupported = true,
                CreatedAt = DateTimeOffset.UtcNow,
                LastSeenAt = DateTimeOffset.UtcNow,
            });
            await db.SaveChangesAsync();
        }

        var msgReq = new S2SDeliverMessageRequest(
            IdempotencyKey: "sec35-ok-" + Guid.NewGuid().ToString("N"),
            OriginServerDomain: sender.Domain,
            RecipientUserId: userId,
            RecipientDeviceId: deviceId,
            MessageType: 0,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("HELLO_SEC35")),
            Sealed: true);
        var outer = RelayEnvelopeCrypto.Seal(
            sender.Signer,
            sender.Domain,
            dest.Domain,
            dest.PubEnc,
            "/v1/s2s/messages",
            JsonSerializer.Serialize(msgReq, JsonOpts),
            maxHops: 3,
            ttl: TimeSpan.FromMinutes(10));
        var bodyBytes = JsonSerializer.SerializeToUtf8Bytes(outer, JsonOpts);

        var resp = await client.SendAsync(SignedRawPost(sender, dest.Domain, bodyBytes, chunked: false));
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
    }

    [Fact]
    public async Task EnforceBodySizeLimitAttribute_RejectsOverflow_AndPassesValidBody()
    {
        var attr = new EnforceBodySizeLimitAttribute(16);

        // Overflow via Content-Length
        var ctxDeclared = NewResourceContext(new MemoryStream(new byte[32]), contentLength: 32);
        await attr.OnResourceExecutionAsync(ctxDeclared, () => throw new InvalidOperationException("must not invoke next"));
        var declaredResult = Assert.IsType<ObjectResult>(ctxDeclared.Result);
        Assert.Equal(StatusCodes.Status413PayloadTooLarge, declaredResult.StatusCode);

        // Overflow via chunked (null Content-Length)
        var ctxChunked = NewResourceContext(new MemoryStream(new byte[32]), contentLength: null);
        await attr.OnResourceExecutionAsync(ctxChunked, async () =>
        {
            var buf = new byte[32];
            _ = await ctxChunked.HttpContext.Request.Body.ReadAsync(buf);
            return new ResourceExecutedContext(ctxChunked, []);
        });
        var chunkedResult = Assert.IsType<ObjectResult>(ctxChunked.Result);
        Assert.Equal(StatusCodes.Status413PayloadTooLarge, chunkedResult.StatusCode);

        // Valid body within limit
        var called = false;
        var ctxOk = NewResourceContext(new MemoryStream(new byte[8]), contentLength: 8);
        await attr.OnResourceExecutionAsync(ctxOk, async () =>
        {
            called = true;
            var buf = new byte[8];
            Assert.Equal(8, await ctxOk.HttpContext.Request.Body.ReadAsync(buf));
            return new ResourceExecutedContext(ctxOk, []);
        });
        Assert.True(called);
        Assert.Null(ctxOk.Result);
    }

    private static ResourceExecutingContext NewResourceContext(Stream body, long? contentLength)
    {
        var http = new DefaultHttpContext();
        http.Request.Body = body;
        http.Request.ContentLength = contentLength;
        var actionCtx = new ActionContext(http, new RouteData(), new ActionDescriptor());
        return new ResourceExecutingContext(actionCtx, [], []);
    }
}
