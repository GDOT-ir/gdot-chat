using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.SealedSender;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSec.Cryptography;
using Xunit;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class SealedSenderTests
{
    private readonly GdotChatWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public SealedSenderTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateClient();
    }

    private async Task<(AuthResultDto Auth, HttpClient Client)> RegisterClientAsync(
        Microsoft.AspNetCore.Mvc.Testing.WebApplicationFactory<Program>? factory = null)
    {
        var host = factory ?? _factory;
        var regClient = host.CreateClient();
        var auth = await regClient.RegisterAsync();
        var authed = host.CreateClient();
        authed.SetBearer(auth.AccessToken);
        return (auth, authed);
    }

    private static byte[] MakeDummySealedBytes(int size = 128)
    {
        var bytes = RandomNumberGenerator.GetBytes(size);
        bytes[0] = 0x01;
        return bytes;
    }

    [Fact]
    public async Task ServerInfo_PublishesSealedSenderAndCertPublicKey()
    {
        var info = await _client.GetFromJsonAsync<ServerInfoController.ServerInfoDto>("/v1/server/info");
        Assert.NotNull(info);
        Assert.True(info!.SealedSender);
        Assert.False(string.IsNullOrWhiteSpace(info.SenderCertPublicKey));
        Assert.Equal(32, Convert.FromBase64String(info.SenderCertPublicKey!).Length);
        // Must be a dedicated key distinct from KtPublicKey.
        Assert.NotEqual(info.KtPublicKey, info.SenderCertPublicKey);
    }

    [Fact]
    public async Task IssueCertificate_ValidEd25519Signature_AndRejectsUnauthenticated()
    {
        var unauthRes = await _client.GetAsync("/v1/sealed/sender-certificate");
        Assert.Equal(HttpStatusCode.Unauthorized, unauthRes.StatusCode);

        var info = await _client.GetFromJsonAsync<ServerInfoController.ServerInfoDto>("/v1/server/info");
        var pubKeyBytes = Convert.FromBase64String(info!.SenderCertPublicKey!);

        var (_, aliceClient) = await RegisterClientAsync();
        var certDto = await aliceClient.GetFromJsonAsync<SenderCertificateDto>("/v1/sealed/sender-certificate");
        Assert.NotNull(certDto);
        Assert.Equal(info.ServerId, certDto!.ServerId);
        Assert.True(certDto.ExpiresAt > certDto.IssuedAt.AddHours(23));

        var certBytes = Convert.FromBase64String(certDto.CertificateBase64);
        Assert.Equal(SenderCertCodec.TotalLength, certBytes.Length);
        Assert.Equal(SenderCertCodec.CertDomain, Encoding.ASCII.GetString(certBytes, 0, 19));

        var body = certBytes[..SenderCertCodec.BodyLength];
        var sig = certBytes[SenderCertCodec.BodyLength..];
        var pubKey = PublicKey.Import(SignatureAlgorithm.Ed25519, pubKeyBytes, KeyBlobFormat.RawPublicKey);
        Assert.True(SignatureAlgorithm.Ed25519.Verify(pubKey, body, sig));
    }

    [Fact]
    public async Task Sealed1To1_DeliveryAccessPolicy_AndDbNullSender_AndDualAccept()
    {
        var (alice, aliceClient) = await RegisterClientAsync();
        var (bob, bobClient) = await RegisterClientAsync();

        var accessKey = RandomNumberGenerator.GetBytes(16);
        var accessKeyHash = SenderCertCodec.HashDeliveryAccessKey(accessKey);

        // Bob enables sealed sender (contacts-only default).
        var putRes = await bobClient.PutAsJsonAsync("/v1/devices/me/delivery-access", new UpdateDeliveryAccessRequest(
            Convert.ToBase64String(accessKeyHash),
            AllowUnidentifiedFromAnyone: false,
            SealedSenderSupported: true));
        Assert.Equal(HttpStatusCode.NoContent, putRes.StatusCode);

        var status = await bobClient.GetFromJsonAsync<DeliveryAccessStatusDto>("/v1/devices/me/delivery-access");
        Assert.Equal(new DeliveryAccessStatusDto(true, false, true), status);

        // Alice checks Bob's capabilities — must NOT leak access key hash.
        var caps = await aliceClient.GetFromJsonAsync<List<DeviceSealedCapabilityDto>>(
            $"/v1/users/{bob.UserId}/sealed-capabilities");
        Assert.NotNull(caps);
        Assert.Contains(caps!, c => c.DeviceId == bob.DeviceId && c.SealedSenderSupported && !c.AllowUnidentifiedFromAnyone);

        var anon = _factory.CreateClient(); // NO Authorization header!
        var sealedPayload = Convert.ToBase64String(MakeDummySealedBytes(256));

        // Missing key -> 401
        var noKeyRes = await anon.PostAsJsonAsync("/v1/sealed/messages", new SendSealedMessageRequest(
            bob.UserId, bob.DeviceId, sealedPayload, null));
        Assert.Equal(HttpStatusCode.Unauthorized, noKeyRes.StatusCode);

        // Wrong key -> 401
        var wrongKeyRes = await anon.PostAsJsonAsync("/v1/sealed/messages", new SendSealedMessageRequest(
            bob.UserId, bob.DeviceId, sealedPayload, Convert.ToBase64String(RandomNumberGenerator.GetBytes(16))));
        Assert.Equal(HttpStatusCode.Unauthorized, wrongKeyRes.StatusCode);

        // Unknown recipient -> identical 401 (anti-probing)
        var unknownRes = await anon.PostAsJsonAsync("/v1/sealed/messages", new SendSealedMessageRequest(
            Guid.NewGuid(), Guid.NewGuid(), sealedPayload, Convert.ToBase64String(accessKey)));
        Assert.Equal(HttpStatusCode.Unauthorized, unknownRes.StatusCode);

        // Valid key -> 201 Created
        var okRes = await anon.PostAsJsonAsync("/v1/sealed/messages", new SendSealedMessageRequest(
            bob.UserId, bob.DeviceId, sealedPayload, Convert.ToBase64String(accessKey)));
        Assert.Equal(HttpStatusCode.Created, okRes.StatusCode);
        var sendResp = await okRes.Content.ReadFromJsonAsync<SendMessageResponse>();
        Assert.NotNull(sendResp);
        Assert.NotEqual(Guid.Empty, sendResp!.EnvelopeId);

        // DB inspection: SenderDeviceId MUST be NULL, Sealed = true, MessageType = 0.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.MessageEnvelopes.AsNoTracking().FirstAsync(e => e.Id == sendResp.EnvelopeId);
            Assert.Null(row.SenderDeviceId);
            Assert.True(row.Sealed);
            Assert.Equal(0, row.MessageType);
        }

        // Bob switches to AllowUnidentifiedFromAnyone = true -> anonymous send without key succeeds.
        var openPut = await bobClient.PutAsJsonAsync("/v1/devices/me/delivery-access", new UpdateDeliveryAccessRequest(
            null, AllowUnidentifiedFromAnyone: true, SealedSenderSupported: true));
        Assert.Equal(HttpStatusCode.NoContent, openPut.StatusCode);

        var openRes = await anon.PostAsJsonAsync("/v1/sealed/messages", new SendSealedMessageRequest(
            bob.UserId, bob.DeviceId, sealedPayload, null));
        Assert.Equal(HttpStatusCode.Created, openRes.StatusCode);

        // Dual-accept: Alice can still send an identified message to Bob.
        var identifiedRes = await aliceClient.PostAsJsonAsync("/v1/messages", new SendMessageRequest(
            bob.UserId, bob.DeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))));
        Assert.Equal(HttpStatusCode.Created, identifiedRes.StatusCode);

        // Pending returns both sealed (null sender) and identified (populated sender).
        var pending = await bobClient.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending");
        Assert.NotNull(pending);
        Assert.Equal(3, pending!.Count);
        var sealedRows = pending.Where(p => p.Sealed).ToList();
        Assert.Equal(2, sealedRows.Count);
        Assert.All(sealedRows, p =>
        {
            Assert.Null(p.SenderDeviceId);
            Assert.Null(p.SenderUserId);
            Assert.Equal(0, p.MessageType);
        });
        var idRow = Assert.Single(pending, p => !p.Sealed);
        Assert.Equal(alice.DeviceId, idRow.SenderDeviceId);
        Assert.Equal(alice.UserId, idRow.SenderUserId);
    }

    [Fact]
    public async Task SealedGroup_FansOutToAllIncludingSenderDevice_WithNullSenderAndUniqueCiphertexts()
    {
        var (alice, aliceClient) = await RegisterClientAsync();
        var (bob, bobClient) = await RegisterClientAsync();

        var aliceKey = RandomNumberGenerator.GetBytes(16);
        var bobKey = RandomNumberGenerator.GetBytes(16);
        await aliceClient.PutAsJsonAsync("/v1/devices/me/delivery-access", new UpdateDeliveryAccessRequest(
            Convert.ToBase64String(SenderCertCodec.HashDeliveryAccessKey(aliceKey)), false, true));
        await bobClient.PutAsJsonAsync("/v1/devices/me/delivery-access", new UpdateDeliveryAccessRequest(
            Convert.ToBase64String(SenderCertCodec.HashDeliveryAccessKey(bobKey)), false, true));

        var group = await SignedGroup.CreateAsync(aliceClient, alice, [bob]);

        // Register a group delivery access key.
        var groupKey = RandomNumberGenerator.GetBytes(16);
        var setGrpKeyRes = await aliceClient.PutAsJsonAsync(
            $"/v1/groups/{group.Id}/delivery-access",
            new UpdateGroupDeliveryAccessRequest(Convert.ToBase64String(SenderCertCodec.HashDeliveryAccessKey(groupKey))));
        Assert.Equal(HttpStatusCode.NoContent, setGrpKeyRes.StatusCode);

        var anon = _factory.CreateClient();
        var ctAlice = Convert.ToBase64String(MakeDummySealedBytes(256));
        var ctBob = Convert.ToBase64String(MakeDummySealedBytes(256));

        // Fan-out includes sender's own device (alice.DeviceId) as well as bob.DeviceId.
        var sendRes = await anon.PostAsJsonAsync($"/v1/sealed/groups/{group.Id}/messages",
            new SendSealedGroupMessageRequest(
                [
                    new SealedGroupRecipientItem(alice.DeviceId, ctAlice),
                    new SealedGroupRecipientItem(bob.DeviceId, ctBob),
                ],
                Convert.ToBase64String(groupKey)));
        Assert.Equal(HttpStatusCode.Created, sendRes.StatusCode);
        var body = await sendRes.Content.ReadFromJsonAsync<SendSealedGroupMessageResponse>();
        Assert.Equal(2, body!.DeliveredCount);

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var rows = await db.MessageEnvelopes.AsNoTracking()
                .Where(e => e.GroupId == group.Id)
                .ToListAsync();
            Assert.Equal(2, rows.Count);
            Assert.All(rows, r =>
            {
                Assert.Null(r.SenderDeviceId);
                Assert.True(r.Sealed);
                Assert.Equal(0, r.MessageType);
            });
            Assert.Equal(2, rows.Select(r => Convert.ToBase64String(r.Ciphertext)).Distinct().Count());
        }
    }

    [Fact]
    public async Task AnonymousAttachment_OneTimeToken_StoresNullSender_AndRecipientDownloads()
    {
        var (alice, aliceClient) = await RegisterClientAsync();
        var (bob, bobClient) = await RegisterClientAsync();

        const int plainSize = 1024;
        var tokenRes = await aliceClient.PostAsJsonAsync("/v1/sealed/attachments/upload-token",
            new IssueUploadTokenRequest(bob.UserId, null, plainSize));
        Assert.Equal(HttpStatusCode.OK, tokenRes.StatusCode);
        var tokenDto = await tokenRes.Content.ReadFromJsonAsync<IssueUploadTokenResponse>();
        Assert.False(string.IsNullOrWhiteSpace(tokenDto?.UploadTokenBase64));

        var anon = _factory.CreateClient();
        var dlTokRaw = RandomNumberGenerator.GetBytes(32);
        var dlTok = Convert.ToBase64String(dlTokRaw);
        var dlTokHash = Convert.ToBase64String(SHA256.HashData(dlTokRaw));
        anon.DefaultRequestHeaders.Add(SealedSenderController.UploadTokenHeader, tokenDto!.UploadTokenBase64);
        anon.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, dlTokHash);

        // Create anonymously
        var createRes = await anon.PostAsJsonAsync("/v1/sealed/attachments",
            new CreateAttachmentRequest(bob.UserId, plainSize, null));
        Assert.Equal(HttpStatusCode.Created, createRes.StatusCode);
        var created = await createRes.Content.ReadFromJsonAsync<CreateAttachmentResponse>();
        Assert.NotNull(created);

        // Reusing the one-time token for a second create must fail with 401.
        var reuseRes = await anon.PostAsJsonAsync("/v1/sealed/attachments",
            new CreateAttachmentRequest(bob.UserId, plainSize, null));
        Assert.Equal(HttpStatusCode.Unauthorized, reuseRes.StatusCode);

        // Upload chunk 0 anonymously (plainSize + 16-byte GCM tag).
        var chunkBytes = RandomNumberGenerator.GetBytes(plainSize + 16);
        using var chunkContent = new ByteArrayContent(chunkBytes);
        chunkContent.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        var putRes = await anon.PutAsync($"/v1/sealed/attachments/{created!.AttachmentId}/chunks/0", chunkContent);
        Assert.Equal(HttpStatusCode.NoContent, putRes.StatusCode);

        // Complete anonymously
        var completeRes = await anon.PostAsync($"/v1/sealed/attachments/{created.AttachmentId}/complete", null);
        Assert.Equal(HttpStatusCode.NoContent, completeRes.StatusCode);

        // DB inspection: SenderDeviceId IS NULL, Anonymous = true, UploadTokenHash cleared on complete.
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var att = await db.Attachments.AsNoTracking().FirstAsync(a => a.Id == created.AttachmentId);
            Assert.Null(att.SenderDeviceId);
            Assert.True(att.Anonymous);
            Assert.Null(att.UploadTokenHash);
        }

        // Anonymous download with valid capability token succeeds without Authorization header.
        using var dlAnonClient = _factory.CreateClient();
        using var dlReq = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{created.AttachmentId}/chunks/0/anonymous");
        dlReq.Headers.Add(AttachmentsController.DownloadTokenHeader, dlTok);
        var dlRes = await dlAnonClient.SendAsync(dlReq);
        Assert.Equal(HttpStatusCode.OK, dlRes.StatusCode);
        Assert.Equal(chunkBytes, await dlRes.Content.ReadAsByteArrayAsync());
    }

    [Fact]
    public async Task AnonymousAttachment_GetStatus_TokenGated_NoBearerRequired()
    {
        var (alice, aliceClient) = await RegisterClientAsync();
        var (bob, _) = await RegisterClientAsync();
        const int plainSize = 1024;

        // Mint attachment A
        var tokARes = await aliceClient.PostAsJsonAsync("/v1/sealed/attachments/upload-token",
            new IssueUploadTokenRequest(bob.UserId, null, plainSize));
        Assert.Equal(HttpStatusCode.OK, tokARes.StatusCode);
        var tokA = (await tokARes.Content.ReadFromJsonAsync<IssueUploadTokenResponse>())!.UploadTokenBase64;
        var anonA = _factory.CreateClient();
        anonA.DefaultRequestHeaders.Add(SealedSenderController.UploadTokenHeader, tokA);
        anonA.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        var createdA = (await (await anonA.PostAsJsonAsync("/v1/sealed/attachments",
            new CreateAttachmentRequest(bob.UserId, plainSize, null))).Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        // Mint attachment B (for cross-attachment token mismatch check)
        var tokBRes = await aliceClient.PostAsJsonAsync("/v1/sealed/attachments/upload-token",
            new IssueUploadTokenRequest(bob.UserId, null, plainSize));
        var tokB = (await tokBRes.Content.ReadFromJsonAsync<IssueUploadTokenResponse>())!.UploadTokenBase64;
        var anonB = _factory.CreateClient();
        anonB.DefaultRequestHeaders.Add(SealedSenderController.UploadTokenHeader, tokB);
        anonB.DefaultRequestHeaders.Add(AttachmentsController.DownloadTokenHashHeader, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        var createdB = (await (await anonB.PostAsJsonAsync("/v1/sealed/attachments",
            new CreateAttachmentRequest(bob.UserId, plainSize, null))).Content.ReadFromJsonAsync<CreateAttachmentResponse>())!;

        // Missing token -> 401
        var noTokClient = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await noTokClient.GetAsync($"/v1/sealed/attachments/{createdA.AttachmentId}")).StatusCode);

        // Invalid token -> 401
        var badTokClient = _factory.CreateClient();
        badTokClient.DefaultRequestHeaders.Add(SealedSenderController.UploadTokenHeader, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
        Assert.Equal(HttpStatusCode.Unauthorized, (await badTokClient.GetAsync($"/v1/sealed/attachments/{createdA.AttachmentId}")).StatusCode);

        // Wrong attachment ID (token A against attachment B) -> 401
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonA.GetAsync($"/v1/sealed/attachments/{createdB.AttachmentId}")).StatusCode);

        // Valid token with NO Authorization header -> 200 with uploadedChunks=[]
        var statusBefore = await anonA.GetAsync($"/v1/sealed/attachments/{createdA.AttachmentId}");
        Assert.Equal(HttpStatusCode.OK, statusBefore.StatusCode);
        Assert.Null(anonA.DefaultRequestHeaders.Authorization);
        var dtoBefore = await statusBefore.Content.ReadFromJsonAsync<AttachmentStatusDto>();
        Assert.NotNull(dtoBefore);
        Assert.Equal(createdA.AttachmentId, dtoBefore!.AttachmentId);
        Assert.Equal("uploading", dtoBefore.Status);
        Assert.Empty(dtoBefore.UploadedChunks);

        // Upload chunk 0 -> status reflects [0]
        var chunkBytes = RandomNumberGenerator.GetBytes(plainSize + 16);
        using var chunkContent = new ByteArrayContent(chunkBytes);
        chunkContent.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        Assert.Equal(HttpStatusCode.NoContent, (await anonA.PutAsync($"/v1/sealed/attachments/{createdA.AttachmentId}/chunks/0", chunkContent)).StatusCode);

        var statusAfter = await anonA.GetAsync($"/v1/sealed/attachments/{createdA.AttachmentId}");
        Assert.Equal(HttpStatusCode.OK, statusAfter.StatusCode);
        var dtoAfter = await statusAfter.Content.ReadFromJsonAsync<AttachmentStatusDto>();
        Assert.Equal([0], dtoAfter!.UploadedChunks);

        // Complete clears UploadTokenHash -> old token rejected 401
        Assert.Equal(HttpStatusCode.NoContent, (await anonA.PostAsync($"/v1/sealed/attachments/{createdA.AttachmentId}/complete", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonA.GetAsync($"/v1/sealed/attachments/{createdA.AttachmentId}")).StatusCode);

        // Authenticated GET /v1/attachments/{id} still rejects unrelated user (sanity)
        var (eve, eveClient) = await RegisterClientAsync();
        _ = alice; _ = eve;
        Assert.Equal(HttpStatusCode.Forbidden, (await eveClient.GetAsync($"/v1/attachments/{createdA.AttachmentId}")).StatusCode);
    }

    [Fact]
    public async Task SealedSend_LogsContainZeroSenderIds()
    {
        var captured = new ConcurrentQueue<string>();
        using var factory = _factory.WithWebHostBuilder(b =>
        {
            b.ConfigureServices(services => services.AddSingleton<ILoggerProvider>(new CapturingLoggerProvider(captured)));
        });

        var (alice, _) = await RegisterClientAsync(factory);
        var (bob, bobClient) = await RegisterClientAsync(factory);

        var accessKey = RandomNumberGenerator.GetBytes(16);
        await bobClient.PutAsJsonAsync("/v1/devices/me/delivery-access", new UpdateDeliveryAccessRequest(
            Convert.ToBase64String(SenderCertCodec.HashDeliveryAccessKey(accessKey)), false, true));

        // Drain registration logs before anonymous sealed send.
        while (captured.TryDequeue(out _)) { }

        var anon = factory.CreateClient();
        var res = await anon.PostAsJsonAsync("/v1/sealed/messages", new SendSealedMessageRequest(
            bob.UserId, bob.DeviceId, Convert.ToBase64String(MakeDummySealedBytes(192)), Convert.ToBase64String(accessKey)));
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);

        var logs = captured.ToArray();
        Assert.NotEmpty(logs);
        foreach (var line in logs)
        {
            Assert.DoesNotContain(alice.UserId.ToString("D"), line, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(alice.DeviceId.ToString("D"), line, StringComparison.OrdinalIgnoreCase);
        }
    }

    private sealed class CapturingLoggerProvider(ConcurrentQueue<string> sink) : ILoggerProvider
    {
        public ILogger CreateLogger(string categoryName) => new CapturingLogger(sink);
        public void Dispose() { }
    }

    private sealed class CapturingLogger(ConcurrentQueue<string> sink) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) => sink.Enqueue(formatter(state, exception));
    }
}
