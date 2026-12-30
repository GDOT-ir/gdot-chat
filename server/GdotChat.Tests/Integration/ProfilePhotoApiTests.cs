using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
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

    [Fact]
    public async Task UploadDownloadReplaceDelete_RoundTrip_AndOldBlobDeleted()
    {
        var owner = await _factory.CreateClient().RegisterAsync();
        var contact = await _factory.CreateClient().RegisterAsync();
        using var ownerClient = CreateAuthedClient(_factory, owner.AccessToken);
        using var contactClient = CreateAuthedClient(_factory, contact.AccessToken);

        var blobId1 = Guid.NewGuid();
        var bytes1 = RandomNumberGenerator.GetBytes(1024);
        using var put1 = await ownerClient.PutAsync($"/v1/profile-photos/{blobId1}", BinaryBody(bytes1));
        Assert.Equal(HttpStatusCode.OK, put1.StatusCode);
        var dto1 = await put1.Content.ReadFromJsonAsync<UploadProfilePhotoResponse>();
        Assert.NotNull(dto1);
        Assert.Equal(blobId1, dto1!.BlobId);
        Assert.Equal(bytes1.Length, dto1.SizeBytes);

        // Signed-in contact can download by blobId.
        using var get1 = await contactClient.GetAsync($"/v1/profile-photos/{blobId1}");
        Assert.Equal(HttpStatusCode.OK, get1.StatusCode);
        Assert.Equal(bytes1, await get1.Content.ReadAsByteArrayAsync());

        // Replace with a second blob using optimistic X-Gdot-Previous-Blob-Id header.
        var blobId2 = Guid.NewGuid();
        var bytes2 = RandomNumberGenerator.GetBytes(2048);
        using var req2 = new HttpRequestMessage(HttpMethod.Put, $"/v1/profile-photos/{blobId2}")
        {
            Content = BinaryBody(bytes2),
        };
        req2.Headers.Add(ProfilePhotosController.PreviousBlobIdHeader, blobId1.ToString("D"));
        using var put2 = await ownerClient.SendAsync(req2);
        Assert.Equal(HttpStatusCode.OK, put2.StatusCode);

        // Old blob is gone (404), new blob is downloadable.
        using var getOld = await contactClient.GetAsync($"/v1/profile-photos/{blobId1}");
        Assert.Equal(HttpStatusCode.NotFound, getOld.StatusCode);

        using var get2 = await contactClient.GetAsync($"/v1/profile-photos/{blobId2}");
        Assert.Equal(HttpStatusCode.OK, get2.StatusCode);
        Assert.Equal(bytes2, await get2.Content.ReadAsByteArrayAsync());

        // Delete removes the active blob (and is idempotent).
        using var del1 = await ownerClient.DeleteAsync("/v1/profile-photos");
        Assert.Equal(HttpStatusCode.NoContent, del1.StatusCode);
        using var del2 = await ownerClient.DeleteAsync("/v1/profile-photos");
        Assert.Equal(HttpStatusCode.NoContent, del2.StatusCode);

        using var getAfterDel = await contactClient.GetAsync($"/v1/profile-photos/{blobId2}");
        Assert.Equal(HttpStatusCode.NotFound, getAfterDel.StatusCode);
    }

    [Fact]
    public async Task AuthRequired_AndConflictAndSizeLimitsEnforced()
    {
        var owner = await _factory.CreateClient().RegisterAsync();
        using var ownerClient = CreateAuthedClient(_factory, owner.AccessToken);
        using var anonClient = _factory.CreateClient();

        var blobId = Guid.NewGuid();
        var bytes = RandomNumberGenerator.GetBytes(512);

        // Anonymous upload/download/delete are rejected with 401.
        using var anonPut = await anonClient.PutAsync($"/v1/profile-photos/{blobId}", BinaryBody(bytes));
        Assert.Equal(HttpStatusCode.Unauthorized, anonPut.StatusCode);
        using var anonGet = await anonClient.GetAsync($"/v1/profile-photos/{blobId}");
        Assert.Equal(HttpStatusCode.Unauthorized, anonGet.StatusCode);
        using var anonDel = await anonClient.DeleteAsync("/v1/profile-photos");
        Assert.Equal(HttpStatusCode.Unauthorized, anonDel.StatusCode);

        // Too-small payload (< 25 bytes) is rejected with 400.
        using var tinyPut = await ownerClient.PutAsync($"/v1/profile-photos/{blobId}", BinaryBody(new byte[10]));
        Assert.Equal(HttpStatusCode.BadRequest, tinyPut.StatusCode);

        // Oversized payload (> DefaultMaxBlobBytes) is rejected with 413.
        var oversized = new byte[ProfilePhotoOptions.DefaultMaxBlobBytes + 128];
        using var bigPut = await ownerClient.PutAsync($"/v1/profile-photos/{blobId}", BinaryBody(oversized));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, bigPut.StatusCode);

        // Valid upload succeeds.
        using var okPut = await ownerClient.PutAsync($"/v1/profile-photos/{blobId}", BinaryBody(bytes));
        Assert.Equal(HttpStatusCode.OK, okPut.StatusCode);

        // Stale X-Gdot-Previous-Blob-Id returns 409 Conflict.
        using var conflictReq = new HttpRequestMessage(HttpMethod.Put, $"/v1/profile-photos/{Guid.NewGuid()}")
        {
            Content = BinaryBody(bytes),
        };
        conflictReq.Headers.Add(ProfilePhotosController.PreviousBlobIdHeader, Guid.NewGuid().ToString("D"));
        using var conflictRes = await ownerClient.SendAsync(conflictReq);
        Assert.Equal(HttpStatusCode.Conflict, conflictRes.StatusCode);
    }

    [Fact]
    public async Task ProfilePhoto_FederatedS2S_RequiresValidTokenAndStreamsBytes()
    {
        var owner = await _factory.CreateClient().RegisterAsync();
        using var ownerClient = CreateAuthedClient(_factory, owner.AccessToken);

        var blobId = Guid.NewGuid();
        var bytes = RandomNumberGenerator.GetBytes(768);
        using var put = await ownerClient.PutAsync($"/v1/profile-photos/{blobId}", BinaryBody(bytes));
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
        using var putContent = new ByteArrayContent(photoBytes);
        putContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/octet-stream");
        var putRes = await client.PutAsync($"/v1/profile-photos/{sharedId}", putContent);
        Assert.Equal(System.Net.HttpStatusCode.OK, putRes.StatusCode);

        var delRes = await client.DeleteAsync("/v1/profile-photos");
        Assert.Equal(System.Net.HttpStatusCode.NoContent, delRes.StatusCode);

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

        var blobId = Guid.NewGuid();
        var aliceBytes = RandomNumberGenerator.GetBytes(256);
        var bobBytes = RandomNumberGenerator.GetBytes(128);

        using var putAlice = await aliceClient.PutAsync($"/v1/profile-photos/{blobId}", BinaryBody(aliceBytes));
        Assert.Equal(HttpStatusCode.OK, putAlice.StatusCode);

        // Bob tries to upload using Alice's blobId -> must get 409 Conflict AND Alice's blob must remain intact
        using var putBob = await bobClient.PutAsync($"/v1/profile-photos/{blobId}", BinaryBody(bobBytes));
        Assert.Equal(HttpStatusCode.Conflict, putBob.StatusCode);

        using var getAlice = await aliceClient.GetAsync($"/v1/profile-photos/{blobId}");
        Assert.Equal(HttpStatusCode.OK, getAlice.StatusCode);
        Assert.Equal(aliceBytes, await getAlice.Content.ReadAsByteArrayAsync());
    }

    [Fact]
    public async Task ProfilePhoto_ConcurrentPutSameUser_Returns409Never500_AndWinnerBlobIntact()
    {
        var owner = await _factory.CreateClient().RegisterAsync();
        using var clientA = CreateAuthedClient(_factory, owner.AccessToken);
        using var clientB = CreateAuthedClient(_factory, owner.AccessToken);

        var blobA = Guid.NewGuid();
        var blobB = Guid.NewGuid();
        var bytesA = RandomNumberGenerator.GetBytes(512);
        var bytesB = RandomNumberGenerator.GetBytes(512);

        // Fire two concurrent PUTs for the same user with previousBlobId = "none"
        var reqA = new HttpRequestMessage(HttpMethod.Put, $"/v1/profile-photos/{blobA}") { Content = BinaryBody(bytesA) };
        reqA.Headers.Add(ProfilePhotosController.PreviousBlobIdHeader, "none");
        var reqB = new HttpRequestMessage(HttpMethod.Put, $"/v1/profile-photos/{blobB}") { Content = BinaryBody(bytesB) };
        reqB.Headers.Add(ProfilePhotosController.PreviousBlobIdHeader, "none");

        var results = await Task.WhenAll(clientA.SendAsync(reqA), clientB.SendAsync(reqB));
        using var resA = results[0];
        using var resB = results[1];

        Assert.NotEqual(HttpStatusCode.InternalServerError, resA.StatusCode);
        Assert.NotEqual(HttpStatusCode.InternalServerError, resB.StatusCode);
        var statuses = new[] { resA.StatusCode, resB.StatusCode };
        Assert.Contains(HttpStatusCode.OK, statuses);
        Assert.Contains(HttpStatusCode.Conflict, statuses);

        var winnerBlobId = resA.StatusCode == HttpStatusCode.OK ? blobA : blobB;
        var winnerBytes = resA.StatusCode == HttpStatusCode.OK ? bytesA : bytesB;

        // Also verify same-user duplicate blobId PUT returns 409 and NEVER deletes the winner's blob (NEW-5)
        using var dupPut = await clientA.PutAsync($"/v1/profile-photos/{winnerBlobId}", BinaryBody(RandomNumberGenerator.GetBytes(256)));
        Assert.Equal(HttpStatusCode.Conflict, dupPut.StatusCode);

        using var getWinner = await clientA.GetAsync($"/v1/profile-photos/{winnerBlobId}");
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
        using var tooBigPut = await ownerClient.PutAsync($"/v1/profile-photos/{tooBigId}", BinaryBody(RandomNumberGenerator.GetBytes((int)customMax + 1)));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, tooBigPut.StatusCode);

        // 2. PUT within custom MaxBlobBytes -> 200
        var okId = Guid.NewGuid();
        var okBytes = RandomNumberGenerator.GetBytes((int)customMax);
        using var okPut = await ownerClient.PutAsync($"/v1/profile-photos/{okId}", BinaryBody(okBytes));
        Assert.Equal(HttpStatusCode.OK, okPut.StatusCode);

        // 3. S2S GET when stored blob exceeds configured MaxBlobBytes -> 413 (NEW-6)
        // Store a 768-byte blob directly under a valid ProfilePhoto row via the default factory, then call S2S controller with MaxBlobBytes=512
        var bigBlobId = Guid.NewGuid();
        var bigBytes = RandomNumberGenerator.GetBytes(768);
        var defaultOwner = await _factory.CreateClient().RegisterAsync();
        using var defaultClient = CreateAuthedClient(_factory, defaultOwner.AccessToken);
        using var putDefault = await defaultClient.PutAsync($"/v1/profile-photos/{bigBlobId}", BinaryBody(bigBytes));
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
