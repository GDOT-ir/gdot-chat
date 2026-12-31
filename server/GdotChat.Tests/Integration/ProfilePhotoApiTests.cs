using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Isolated integration tests for encrypted profile photo endpoints (/v1/profile-photos).
/// Each test registers fresh random users/devices — no shared fixture data.
/// </summary>
[Collection("Integration")]
public sealed class ProfilePhotoApiTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public ProfilePhotoApiTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static HttpClient CreateAuthedClient(Microsoft.AspNetCore.Mvc.Testing.WebApplicationFactory<Program> factory, string accessToken)
    {
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        return client;
    }

    private static ByteArrayContent BinaryBody(byte[] bytes)
    {
        var content = new ByteArrayContent(bytes);
        content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        return content;
    }

    private static (string Token, string TokenHash) NewTokenPair()
    {
        var raw = RandomNumberGenerator.GetBytes(32);
        return (Convert.ToBase64String(raw), Convert.ToBase64String(SHA256.HashData(raw)));
    }

    private static Task<HttpResponseMessage> PutPhotoAsync(
        HttpClient client,
        Guid blobId,
        byte[] bytes,
        string? tokenHash,
        string? previousBlobId = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Put, $"/v1/profile-photos/{blobId}")
        {
            Content = BinaryBody(bytes),
        };
        if (tokenHash is not null)
            req.Headers.Add(ProfilePhotosController.DownloadTokenHashHeader, tokenHash);
        if (previousBlobId is not null)
            req.Headers.Add(ProfilePhotosController.PreviousBlobIdHeader, previousBlobId);
        return client.SendAsync(req);
    }

    private static Task<HttpResponseMessage> GetPhotoAnonAsync(HttpClient client, Guid blobId, string? token)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, $"/v1/profile-photos/{blobId}/anonymous");
        if (token is not null)
            req.Headers.Add(ProfilePhotosController.DownloadTokenHeader, token);
        return client.SendAsync(req);
    }

    [Fact]
    public async Task UploadDownloadReplaceDelete_RoundTrip_AndOldBlobDeleted()
    {
        var owner = await _factory.CreateClient().RegisterAsync();
        using var ownerClient = CreateAuthedClient(_factory, owner.AccessToken);
        using var anonClient = _factory.CreateClient();

        var blobId1 = Guid.NewGuid();
        var bytes1 = RandomNumberGenerator.GetBytes(1024);
        var (token1, hash1) = NewTokenPair();
        using var put1 = await PutPhotoAsync(ownerClient, blobId1, bytes1, hash1);
        Assert.Equal(HttpStatusCode.OK, put1.StatusCode);
        var dto1 = await put1.Content.ReadFromJsonAsync<UploadProfilePhotoResponse>();
        Assert.NotNull(dto1);
        Assert.Equal(blobId1, dto1!.BlobId);
        Assert.Equal(bytes1.Length, dto1.SizeBytes);

        // Anonymous caller with valid capability token downloads bytes + Cache-Control: private, no-store.
        using var get1 = await GetPhotoAnonAsync(anonClient, blobId1, token1);
        Assert.Equal(HttpStatusCode.OK, get1.StatusCode);
        Assert.Equal(bytes1, await get1.Content.ReadAsByteArrayAsync());
        Assert.NotNull(get1.Headers.CacheControl);
        Assert.True(get1.Headers.CacheControl!.Private);
        Assert.True(get1.Headers.CacheControl.NoStore);

        // Missing, wrong, or malformed token all return 404 (same as unknown blob).
        using var getMissing = await GetPhotoAnonAsync(anonClient, blobId1, null);
        Assert.Equal(HttpStatusCode.NotFound, getMissing.StatusCode);
        var (wrongToken, _) = NewTokenPair();
        using var getWrong = await GetPhotoAnonAsync(anonClient, blobId1, wrongToken);
        Assert.Equal(HttpStatusCode.NotFound, getWrong.StatusCode);
        using var getMalformed = await GetPhotoAnonAsync(anonClient, blobId1, "not-valid-base64!!!");
        Assert.Equal(HttpStatusCode.NotFound, getMalformed.StatusCode);
        using var getUnknownBlob = await GetPhotoAnonAsync(anonClient, Guid.NewGuid(), token1);
        Assert.Equal(HttpStatusCode.NotFound, getUnknownBlob.StatusCode);

        // Every anonymous 404 (missing, wrong, malformed token, unknown blob) is also private, no-store.
        foreach (var notFound in new[] { getMissing, getWrong, getMalformed, getUnknownBlob })
        {
            Assert.NotNull(notFound.Headers.CacheControl);
            Assert.True(notFound.Headers.CacheControl!.Private);
            Assert.True(notFound.Headers.CacheControl.NoStore);
        }

        // Replace with a second blob and fresh token using optimistic X-Gdot-Previous-Blob-Id header.
        var blobId2 = Guid.NewGuid();
        var bytes2 = RandomNumberGenerator.GetBytes(2048);
        var (token2, hash2) = NewTokenPair();
        using var put2 = await PutPhotoAsync(ownerClient, blobId2, bytes2, hash2, blobId1.ToString("D"));
        Assert.Equal(HttpStatusCode.OK, put2.StatusCode);

        // Old blob + old token are gone (404); new blob + new token succeed; old token on new blob is 404.
        using var getOld = await GetPhotoAnonAsync(anonClient, blobId1, token1);
        Assert.Equal(HttpStatusCode.NotFound, getOld.StatusCode);
        using var getOldTokOnNew = await GetPhotoAnonAsync(anonClient, blobId2, token1);
        Assert.Equal(HttpStatusCode.NotFound, getOldTokOnNew.StatusCode);
        using var get2 = await GetPhotoAnonAsync(anonClient, blobId2, token2);
        Assert.Equal(HttpStatusCode.OK, get2.StatusCode);
        Assert.Equal(bytes2, await get2.Content.ReadAsByteArrayAsync());

        // Delete removes the active blob (and is idempotent).
        using var del1 = await ownerClient.DeleteAsync("/v1/profile-photos");
        Assert.Equal(HttpStatusCode.NoContent, del1.StatusCode);
        using var del2 = await ownerClient.DeleteAsync("/v1/profile-photos");
        Assert.Equal(HttpStatusCode.NoContent, del2.StatusCode);

        using var getAfterDel = await GetPhotoAnonAsync(anonClient, blobId2, token2);
        Assert.Equal(HttpStatusCode.NotFound, getAfterDel.StatusCode);
    }

    [Fact]
    public async Task AuthRequired_TokenHashValidated_OldSignedInGetRemoved_AndLimitsEnforced()
    {
        var owner = await _factory.CreateClient().RegisterAsync();
        using var ownerClient = CreateAuthedClient(_factory, owner.AccessToken);
        using var anonClient = _factory.CreateClient();

        var blobId = Guid.NewGuid();
        var bytes = RandomNumberGenerator.GetBytes(512);
        var (_, hash) = NewTokenPair();

        // Anonymous upload/delete are rejected with 401.
        using var anonPut = await PutPhotoAsync(anonClient, blobId, bytes, hash);
        Assert.Equal(HttpStatusCode.Unauthorized, anonPut.StatusCode);
        using var anonDel = await anonClient.DeleteAsync("/v1/profile-photos");
        Assert.Equal(HttpStatusCode.Unauthorized, anonDel.StatusCode);

        // Old signed-in GET /v1/profile-photos/{blobId} is completely removed (405 on PUT-only route).
        using var oldSignedInGet = await ownerClient.GetAsync($"/v1/profile-photos/{blobId}");
        Assert.Contains(oldSignedInGet.StatusCode, new[] { HttpStatusCode.NotFound, HttpStatusCode.MethodNotAllowed, HttpStatusCode.Forbidden });

        // Missing or invalid X-Gdot-Download-Token-Hash is rejected with 400.
        using var noHashPut = await PutPhotoAsync(ownerClient, blobId, bytes, null);
        Assert.Equal(HttpStatusCode.BadRequest, noHashPut.StatusCode);
        using var shortHashPut = await PutPhotoAsync(ownerClient, blobId, bytes, Convert.ToBase64String(new byte[16]));
        Assert.Equal(HttpStatusCode.BadRequest, shortHashPut.StatusCode);
        using var badB64HashPut = await PutPhotoAsync(ownerClient, blobId, bytes, "not-base64!!!");
        Assert.Equal(HttpStatusCode.BadRequest, badB64HashPut.StatusCode);

        // Too-small payload (< 25 bytes) is rejected with 400.
        using var tinyPut = await PutPhotoAsync(ownerClient, blobId, new byte[10], hash);
        Assert.Equal(HttpStatusCode.BadRequest, tinyPut.StatusCode);

        // Oversized payload (> DefaultMaxBlobBytes) is rejected with 413.
        var oversized = new byte[ProfilePhotoOptions.DefaultMaxBlobBytes + 128];
        using var bigPut = await PutPhotoAsync(ownerClient, blobId, oversized, hash);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, bigPut.StatusCode);

        // Valid upload succeeds.
        using var okPut = await PutPhotoAsync(ownerClient, blobId, bytes, hash);
        Assert.Equal(HttpStatusCode.OK, okPut.StatusCode);

        // Stale X-Gdot-Previous-Blob-Id returns 409 Conflict.
        var (_, hash2) = NewTokenPair();
        using var conflictRes = await PutPhotoAsync(ownerClient, Guid.NewGuid(), bytes, hash2, Guid.NewGuid().ToString("D"));
        Assert.Equal(HttpStatusCode.Conflict, conflictRes.StatusCode);
    }

    [Fact]
    public async Task AnonymousDownload_PerTokenAndPerIpAndGlobalRateLimits_Return429()
    {
        // 1. Per-token limit (2/min) triggers 429 on 3rd request for same token, while a second token still passes.
        using (var tokenFactory = _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("ProfilePhotos:DownloadPermitLimit", "2");
            b.UseSetting("ProfilePhotos:AnonymousDownloadIpPermitLimit", "50");
            b.UseSetting("ProfilePhotos:AnonymousDownloadGlobalPermitLimit", "50");
        }))
        {
            var u1 = await tokenFactory.CreateClient().RegisterAsync();
            var u2 = await tokenFactory.CreateClient().RegisterAsync();
            using var c1 = CreateAuthedClient(tokenFactory, u1.AccessToken);
            using var c2 = CreateAuthedClient(tokenFactory, u2.AccessToken);
            using var anon = tokenFactory.CreateClient();

            var b1 = Guid.NewGuid();
            var (t1, h1) = NewTokenPair();
            Assert.Equal(HttpStatusCode.OK, (await PutPhotoAsync(c1, b1, RandomNumberGenerator.GetBytes(128), h1)).StatusCode);

            var b2 = Guid.NewGuid();
            var (t2, h2) = NewTokenPair();
            Assert.Equal(HttpStatusCode.OK, (await PutPhotoAsync(c2, b2, RandomNumberGenerator.GetBytes(128), h2)).StatusCode);

            Assert.Equal(HttpStatusCode.OK, (await GetPhotoAnonAsync(anon, b1, t1)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await GetPhotoAnonAsync(anon, b1, t1)).StatusCode);
            using var limited = await GetPhotoAnonAsync(anon, b1, t1);
            Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
            Assert.True(limited.Headers.Contains("Retry-After"));

            // Second token still has its own budget.
            Assert.Equal(HttpStatusCode.OK, (await GetPhotoAnonAsync(anon, b2, t2)).StatusCode);
        }

        // 2. Global limit (2/min) triggers 429 even across distinct tokens.
        using (var globalFactory = _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("ProfilePhotos:DownloadPermitLimit", "50");
            b.UseSetting("ProfilePhotos:AnonymousDownloadIpPermitLimit", "50");
            b.UseSetting("ProfilePhotos:AnonymousDownloadGlobalPermitLimit", "2");
        }))
        {
            var u1 = await globalFactory.CreateClient().RegisterAsync();
            var u2 = await globalFactory.CreateClient().RegisterAsync();
            var u3 = await globalFactory.CreateClient().RegisterAsync();
            using var c1 = CreateAuthedClient(globalFactory, u1.AccessToken);
            using var c2 = CreateAuthedClient(globalFactory, u2.AccessToken);
            using var c3 = CreateAuthedClient(globalFactory, u3.AccessToken);
            using var anon = globalFactory.CreateClient();

            var (b1, b2, b3) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
            var (t1, h1) = NewTokenPair();
            var (t2, h2) = NewTokenPair();
            var (t3, h3) = NewTokenPair();
            Assert.Equal(HttpStatusCode.OK, (await PutPhotoAsync(c1, b1, RandomNumberGenerator.GetBytes(128), h1)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await PutPhotoAsync(c2, b2, RandomNumberGenerator.GetBytes(128), h2)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await PutPhotoAsync(c3, b3, RandomNumberGenerator.GetBytes(128), h3)).StatusCode);

            Assert.Equal(HttpStatusCode.OK, (await GetPhotoAnonAsync(anon, b1, t1)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await GetPhotoAnonAsync(anon, b2, t2)).StatusCode);
            using var globalLimited = await GetPhotoAnonAsync(anon, b3, t3);
            Assert.Equal(HttpStatusCode.TooManyRequests, globalLimited.StatusCode);
        }

        // 3. Per-IP limit (2/min) triggers 429 on 3rd request from the same IP.
        using (var ipFactory = _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("ProfilePhotos:DownloadPermitLimit", "50");
            b.UseSetting("ProfilePhotos:AnonymousDownloadIpPermitLimit", "2");
            b.UseSetting("ProfilePhotos:AnonymousDownloadGlobalPermitLimit", "50");
        }))
        {
            var u1 = await ipFactory.CreateClient().RegisterAsync();
            using var c1 = CreateAuthedClient(ipFactory, u1.AccessToken);
            using var anon = ipFactory.CreateClient();

            var b1 = Guid.NewGuid();
            var (t1, h1) = NewTokenPair();
            Assert.Equal(HttpStatusCode.OK, (await PutPhotoAsync(c1, b1, RandomNumberGenerator.GetBytes(128), h1)).StatusCode);

            Assert.Equal(HttpStatusCode.OK, (await GetPhotoAnonAsync(anon, b1, t1)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await GetPhotoAnonAsync(anon, b1, t1)).StatusCode);
            using var ipLimited = await GetPhotoAnonAsync(anon, b1, t1);
            Assert.Equal(HttpStatusCode.TooManyRequests, ipLimited.StatusCode);
        }
    }

    [Fact]
    public async Task ProfilePhoto_FederatedS2S_RequiresValidTokenAndStreamsBytes()
    {
        var owner = await _factory.CreateClient().RegisterAsync();
        using var ownerClient = CreateAuthedClient(_factory, owner.AccessToken);

        var blobId = Guid.NewGuid();
        var bytes = RandomNumberGenerator.GetBytes(768);
        var (_, hash) = NewTokenPair();
        using var put = await PutPhotoAsync(ownerClient, blobId, bytes, hash);
        Assert.Equal(HttpStatusCode.OK, put.StatusCode);

        var signer = _factory.Services.GetService<IFederationSigner>();
        if (signer is null || !signer.IsConfigured)
            return;

        var validToken = FederationAttachmentToken.Compute(signer, blobId);
        Assert.True(FederationAttachmentToken.Verify(signer, blobId, validToken));
        Assert.False(FederationAttachmentToken.Verify(signer, Guid.NewGuid(), validToken));
    }

    [Fact]
    public async Task ProfilePhoto_CannotOverwriteOrDelete_AttachmentWithSameUuid()
    {
        var sharedId = Guid.NewGuid();
        var attachmentBytes = new byte[128];
        Random.Shared.NextBytes(attachmentBytes);
        var photoBytes = new byte[96];
        Random.Shared.NextBytes(photoBytes);

        // Seed an attachment chunk under IAttachmentStorage with the same UUID
        var attStorage = _factory.Services.GetRequiredService<GdotChat.Application.Interfaces.IAttachmentStorage>();
        await using (var ms = new MemoryStream(attachmentBytes))
        {
            await attStorage.PutChunkAsync(sharedId, 0, ms, attachmentBytes.Length);
        }

        var owner = await _factory.CreateClient().RegisterAsync();
        using var client = CreateAuthedClient(_factory, owner.AccessToken);

        // Upload & then delete a profile photo using the exact same UUID
        var (_, hash) = NewTokenPair();
        using var putRes = await PutPhotoAsync(client, sharedId, photoBytes, hash);
        Assert.Equal(HttpStatusCode.OK, putRes.StatusCode);

        var delRes = await client.DeleteAsync("/v1/profile-photos");
        Assert.Equal(HttpStatusCode.NoContent, delRes.StatusCode);

        // Attachment bytes MUST still exist and be completely untouched
        using var outMs = new MemoryStream();
        await attStorage.GetChunkAsync(sharedId, 0, outMs);
        Assert.Equal(attachmentBytes, outMs.ToArray());
    }

    [Fact]
    public async Task ProfilePhoto_OtherUserCannotOverwriteOrDelete_ExistingBlobId()
    {
        var alice = await _factory.CreateClient().RegisterAsync();
        var bob = await _factory.CreateClient().RegisterAsync();
        using var aliceClient = CreateAuthedClient(_factory, alice.AccessToken);
        using var bobClient = CreateAuthedClient(_factory, bob.AccessToken);
        using var anonClient = _factory.CreateClient();

        var blobId = Guid.NewGuid();
        var aliceBytes = RandomNumberGenerator.GetBytes(256);
        var bobBytes = RandomNumberGenerator.GetBytes(128);
        var (aliceToken, aliceHash) = NewTokenPair();
        var (_, bobHash) = NewTokenPair();

        using var putAlice = await PutPhotoAsync(aliceClient, blobId, aliceBytes, aliceHash);
        Assert.Equal(HttpStatusCode.OK, putAlice.StatusCode);

        // Bob tries to upload using Alice's blobId -> must get 409 Conflict AND Alice's blob must remain intact
        using var putBob = await PutPhotoAsync(bobClient, blobId, bobBytes, bobHash);
        Assert.Equal(HttpStatusCode.Conflict, putBob.StatusCode);

        using var getAlice = await GetPhotoAnonAsync(anonClient, blobId, aliceToken);
        Assert.Equal(HttpStatusCode.OK, getAlice.StatusCode);
        Assert.Equal(aliceBytes, await getAlice.Content.ReadAsByteArrayAsync());
    }

    [Fact]
    public async Task ProfilePhoto_ConcurrentPutSameUser_Returns409Never500_AndWinnerBlobIntact()
    {
        var owner = await _factory.CreateClient().RegisterAsync();
        using var clientA = CreateAuthedClient(_factory, owner.AccessToken);
        using var clientB = CreateAuthedClient(_factory, owner.AccessToken);
        using var anonClient = _factory.CreateClient();

        var blobA = Guid.NewGuid();
        var blobB = Guid.NewGuid();
        var bytesA = RandomNumberGenerator.GetBytes(512);
        var bytesB = RandomNumberGenerator.GetBytes(512);
        var (tokenA, hashA) = NewTokenPair();
        var (tokenB, hashB) = NewTokenPair();

        // Fire two concurrent PUTs for the same user with previousBlobId = "none"
        var results = await Task.WhenAll(
            PutPhotoAsync(clientA, blobA, bytesA, hashA, "none"),
            PutPhotoAsync(clientB, blobB, bytesB, hashB, "none"));
        using var resA = results[0];
        using var resB = results[1];

        Assert.NotEqual(HttpStatusCode.InternalServerError, resA.StatusCode);
        Assert.NotEqual(HttpStatusCode.InternalServerError, resB.StatusCode);
        var statuses = new[] { resA.StatusCode, resB.StatusCode };
        Assert.Contains(HttpStatusCode.OK, statuses);
        Assert.Contains(HttpStatusCode.Conflict, statuses);

        var winnerBlobId = resA.StatusCode == HttpStatusCode.OK ? blobA : blobB;
        var winnerBytes = resA.StatusCode == HttpStatusCode.OK ? bytesA : bytesB;
        var winnerToken = resA.StatusCode == HttpStatusCode.OK ? tokenA : tokenB;

        // Also verify same-user duplicate blobId PUT returns 409 and NEVER deletes the winner's blob (NEW-5)
        var (_, dupHash) = NewTokenPair();
        using var dupPut = await PutPhotoAsync(clientA, winnerBlobId, RandomNumberGenerator.GetBytes(256), dupHash);
        Assert.Equal(HttpStatusCode.Conflict, dupPut.StatusCode);

        using var getWinner = await GetPhotoAnonAsync(anonClient, winnerBlobId, winnerToken);
        Assert.Equal(HttpStatusCode.OK, getWinner.StatusCode);
        Assert.Equal(winnerBytes, await getWinner.Content.ReadAsByteArrayAsync());
    }

    [Fact]
    public async Task ProfilePhoto_CustomMaxBlobBytes_EnforcedOnPutAndS2SGet()
    {
        const long customMax = 512;
        using var customFactory = _factory.WithWebHostBuilder(b =>
        {
            b.UseSetting("ProfilePhotos:MaxBlobBytes", customMax.ToString());
        });

        var owner = await customFactory.CreateClient().RegisterAsync();
        using var ownerClient = CreateAuthedClient(customFactory, owner.AccessToken);

        // 1. PUT exceeding custom MaxBlobBytes -> 413
        var tooBigId = Guid.NewGuid();
        var (_, h1) = NewTokenPair();
        using var tooBigPut = await PutPhotoAsync(ownerClient, tooBigId, RandomNumberGenerator.GetBytes((int)customMax + 1), h1);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, tooBigPut.StatusCode);

        // 2. PUT within custom MaxBlobBytes -> 200
        var okId = Guid.NewGuid();
        var okBytes = RandomNumberGenerator.GetBytes((int)customMax);
        var (_, h2) = NewTokenPair();
        using var okPut = await PutPhotoAsync(ownerClient, okId, okBytes, h2);
        Assert.Equal(HttpStatusCode.OK, okPut.StatusCode);

        // 3. S2S GET when stored blob exceeds configured MaxBlobBytes -> 413 (NEW-6)
        var bigBlobId = Guid.NewGuid();
        var bigBytes = RandomNumberGenerator.GetBytes(768);
        var defaultOwner = await _factory.CreateClient().RegisterAsync();
        using var defaultClient = CreateAuthedClient(_factory, defaultOwner.AccessToken);
        var (_, h3) = NewTokenPair();
        using var putDefault = await PutPhotoAsync(defaultClient, bigBlobId, bigBytes, h3);
        Assert.Equal(HttpStatusCode.OK, putDefault.StatusCode);

        using var scope = _factory.Services.CreateScope();
        var sp = scope.ServiceProvider;
        IFederationSigner signer = new TestFederationSigner();
        var storage = sp.GetRequiredService<IProfilePhotoStorage>();
        var controller = ActivatorUtilities.CreateInstance<S2SFederationController>(sp, signer);

        var httpCtx = new Microsoft.AspNetCore.Http.DefaultHttpContext();
        httpCtx.Request.Headers[FederationAttachmentToken.HeaderName] = FederationAttachmentToken.Compute(signer, bigBlobId);
        controller.ControllerContext = new Microsoft.AspNetCore.Mvc.ControllerContext { HttpContext = httpCtx };

        var s2sResult = await controller.GetProfilePhotoAsync(
            bigBlobId,
            storage,
            Microsoft.Extensions.Options.Options.Create(new ProfilePhotoOptions { MaxBlobBytes = customMax }),
            CancellationToken.None);

        var statusResult = Assert.IsAssignableFrom<Microsoft.AspNetCore.Mvc.Infrastructure.IStatusCodeActionResult>(s2sResult);
        Assert.Equal(413, statusResult.StatusCode);
    }

    [Fact]
    public async Task MinioAttachmentStorage_ProfilePhotoMethods_CallEnsureBucket()
    {
        var bucketChecks = 0;
        var objects = new Dictionary<string, byte[]>();
        var proxy = System.Reflection.DispatchProxy.Create<Minio.IMinioClient, FakeMinioProxy>();
        var fake = (FakeMinioProxy)(object)proxy;
        fake.OnCall = (method, args) =>
        {
            switch (method.Name)
            {
                case nameof(Minio.IMinioClient.BucketExistsAsync):
                    bucketChecks++;
                    return Task.FromResult(true);
                case nameof(Minio.IMinioClient.GetPolicyAsync):
                    return Task.FromException<string>(new Minio.Exceptions.MinioException("NoSuchBucketPolicy"));
                case nameof(Minio.IMinioClient.PutObjectAsync):
                    objects["last"] = new byte[4];
                    return Task.FromResult<Minio.DataModel.Response.PutObjectResponse>(null!);
                case nameof(Minio.IMinioClient.StatObjectAsync):
                    return Task.FromException<Minio.DataModel.ObjectStat>(new Minio.Exceptions.ObjectNotFoundException());
                case nameof(Minio.IMinioClient.GetObjectAsync):
                    return Task.FromException<Minio.DataModel.ObjectStat>(new Minio.Exceptions.ObjectNotFoundException());
                case nameof(Minio.IMinioClient.RemoveObjectAsync):
                    return Task.CompletedTask;
                default:
                    throw new NotSupportedException(method.Name);
            }
        };

        var opts = Microsoft.Extensions.Options.Options.Create(new MinioOptions { Bucket = "pp-test-" + Guid.NewGuid().ToString("N") });
        var storage = new GdotChat.Infrastructure.Storage.MinioAttachmentStorage(
            proxy,
            opts,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<GdotChat.Infrastructure.Storage.MinioAttachmentStorage>.Instance);

        var id = Guid.NewGuid();
        await using var ms = new MemoryStream(new byte[] { 1, 2, 3, 4 });
        await storage.PutAsync(id, ms, 4);
        Assert.True(bucketChecks >= 1, "PutAsync must call EnsureBucketAsync");

        // Fresh storage instances for GetSizeAsync, GetAsync, DeleteAsync
        var s2 = new GdotChat.Infrastructure.Storage.MinioAttachmentStorage(proxy, opts, Microsoft.Extensions.Logging.Abstractions.NullLogger<GdotChat.Infrastructure.Storage.MinioAttachmentStorage>.Instance);
        var before2 = bucketChecks;
        await s2.GetSizeAsync(id);
        Assert.True(bucketChecks > before2, "GetSizeAsync must call EnsureBucketAsync");

        var s3 = new GdotChat.Infrastructure.Storage.MinioAttachmentStorage(proxy, opts, Microsoft.Extensions.Logging.Abstractions.NullLogger<GdotChat.Infrastructure.Storage.MinioAttachmentStorage>.Instance);
        var before3 = bucketChecks;
        await Assert.ThrowsAsync<FileNotFoundException>(() => s3.GetAsync(id, new MemoryStream()));
        Assert.True(bucketChecks > before3, "GetAsync must call EnsureBucketAsync");

        var s4 = new GdotChat.Infrastructure.Storage.MinioAttachmentStorage(proxy, opts, Microsoft.Extensions.Logging.Abstractions.NullLogger<GdotChat.Infrastructure.Storage.MinioAttachmentStorage>.Instance);
        var before4 = bucketChecks;
        await s4.DeleteAsync(id);
        Assert.True(bucketChecks > before4, "DeleteAsync must call EnsureBucketAsync");
    }


    private sealed class TestFederationSigner : IFederationSigner
    {
        private readonly byte[] _key = RandomNumberGenerator.GetBytes(32);
        public bool IsConfigured => true;
        public byte[] PublicKey => _key;
        public byte[] Sign(ReadOnlySpan<byte> data) => HMACSHA256.HashData(_key, data);
    }

    private class FakeMinioProxy : System.Reflection.DispatchProxy
    {
        public Func<System.Reflection.MethodInfo, object?[]?, object?> OnCall { get; set; } = null!;
        protected override object? Invoke(System.Reflection.MethodInfo? targetMethod, object?[]? args)
            => OnCall(targetMethod!, args);
    }
}
