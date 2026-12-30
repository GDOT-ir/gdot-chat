using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Minio;
using Minio.DataModel.Args;
using Minio.DataModel.Encryption;
using Minio.Exceptions;
using System.Runtime.ExceptionServices;
using System.Text.Json;

namespace GdotChat.Infrastructure.Storage;

public sealed class MinioAttachmentStorage : IAttachmentStorage, IProfilePhotoStorage
{
    private readonly IMinioClient _client;
    private readonly MinioOptions _options;
    private readonly ILogger<MinioAttachmentStorage> _logger;
    private readonly SemaphoreSlim _bucketLock = new(1, 1);
    private bool _bucketReady;

    public MinioAttachmentStorage(
        IMinioClient client,
        IOptions<MinioOptions> options,
        ILogger<MinioAttachmentStorage> logger)
    {
        _client = client;
        _options = options.Value;
        _logger = logger;
    }

    public async Task PutChunkAsync(
        Guid attachmentId,
        int chunkIndex,
        Stream ciphertext,
        long sizeBytes,
        CancellationToken ct = default)
    {
        await EnsureBucketAsync(ct);
        var args = new PutObjectArgs()
            .WithBucket(_options.Bucket)
            .WithObject(ObjectName(attachmentId, chunkIndex))
            .WithStreamData(ciphertext)
            .WithObjectSize(sizeBytes)
            .WithContentType("application/octet-stream");
        ApplySse(args);
        await _client.PutObjectAsync(args, ct);
    }

    public async Task GetChunkAsync(
        Guid attachmentId,
        int chunkIndex,
        Stream destination,
        CancellationToken ct = default)
    {
        await EnsureBucketAsync(ct);
        try
        {
            var args = new GetObjectArgs()
                .WithBucket(_options.Bucket)
                .WithObject(ObjectName(attachmentId, chunkIndex))
                .WithCallbackStream(async (stream, token) =>
                {
                    await stream.CopyToAsync(destination, token);
                });
            await _client.GetObjectAsync(args, ct);
        }
        catch (ObjectNotFoundException)
        {
            throw new FileNotFoundException("chunk missing");
        }
        catch (MinioException ex) when (ex.Message.Contains("Not Found", StringComparison.OrdinalIgnoreCase))
        {
            throw new FileNotFoundException("chunk missing");
        }
    }

    public async Task<bool> ChunkExistsAsync(
        Guid attachmentId,
        int chunkIndex,
        CancellationToken ct = default)
    {
        var size = await GetChunkSizeAsync(attachmentId, chunkIndex, ct);
        return size is not null;
    }

    public async Task<long?> GetChunkSizeAsync(
        Guid attachmentId,
        int chunkIndex,
        CancellationToken ct = default)
    {
        await EnsureBucketAsync(ct);
        try
        {
            var stat = await _client.StatObjectAsync(
                new StatObjectArgs()
                    .WithBucket(_options.Bucket)
                    .WithObject(ObjectName(attachmentId, chunkIndex)),
                ct);
            return stat.Size;
        }
        catch (ObjectNotFoundException)
        {
            return null;
        }
        catch (MinioException ex) when (ex.Message.Contains("Not Found", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
    }

    public async Task<IReadOnlyList<StoredChunkInfo>> ListChunksAsync(
        Guid attachmentId,
        int chunkCount,
        CancellationToken ct = default)
    {
        var found = new List<StoredChunkInfo>();
        for (var i = 0; i < chunkCount; i++)
        {
            var size = await GetChunkSizeAsync(attachmentId, i, ct);
            if (size is not null)
                found.Add(new StoredChunkInfo(i, size.Value));
        }
        return found;
    }

    public async Task DeleteAttachmentAsync(
        Guid attachmentId,
        int chunkCount,
        CancellationToken ct = default)
    {
        if (chunkCount <= 0)
            return;

        await EnsureBucketAsync(ct);
        List<Exception>? failures = null;
        for (var i = 0; i < chunkCount; i++)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                await _client.RemoveObjectAsync(
                    new RemoveObjectArgs()
                        .WithBucket(_options.Bucket)
                        .WithObject(ObjectName(attachmentId, i)),
                    ct);
            }
            catch (ObjectNotFoundException)
            {
            }
            catch (MinioException ex) when (IsObjectNotFound(ex))
            {
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed to delete chunk {AttachmentId}/{Index}", attachmentId, i);
                (failures ??= []).Add(ex);
            }
        }

        if (failures is { Count: 1 })
            ExceptionDispatchInfo.Capture(failures[0]).Throw();
        if (failures is { Count: > 1 })
            throw new AggregateException($"Failed to delete {failures.Count} chunk(s) for object {attachmentId}.", failures);
    }

    internal static bool IsObjectNotFound(MinioException ex) =>
        string.Equals(ex.Response?.Code, "NoSuchKey", StringComparison.OrdinalIgnoreCase)
        || string.Equals(ex.Response?.Code, "NotFound", StringComparison.OrdinalIgnoreCase)
        || string.Equals(ex.Response?.Code, "NoSuchObject", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("NoSuchKey", StringComparison.OrdinalIgnoreCase);

    private async Task EnsureBucketAsync(CancellationToken ct)
    {
        if (_bucketReady) return;
        await _bucketLock.WaitAsync(ct);
        try
        {
            if (_bucketReady) return;
            var exists = await _client.BucketExistsAsync(
                new BucketExistsArgs().WithBucket(_options.Bucket), ct);
            if (!exists)
            {
                await _client.MakeBucketAsync(
                    new MakeBucketArgs().WithBucket(_options.Bucket).WithLocation(_options.Region),
                    ct);
            }
            // SEC-15: a freshly created bucket has no policy (private). Verify an existing bucket did
            // not get a public/anonymous policy attached out of band.
            await EnsureBucketPrivateAsync(ct);
            _bucketReady = true;
        }
        finally
        {
            _bucketLock.Release();
        }
    }

    /// <summary>
    /// SEC-15: removes the bucket policy when it grants access to anonymous ("*") principals, and logs
    /// it. A missing policy (RustFS/S3 answer <c>NoSuchBucketPolicy</c>) is the normal private default.
    /// Policies that only name specific principals are left untouched. If the public policy cannot be
    /// removed, initialization fails so the bucket is never silently served as public.
    /// </summary>
    private async Task EnsureBucketPrivateAsync(CancellationToken ct)
    {
        string? policy;
        try
        {
            policy = await _client.GetPolicyAsync(new GetPolicyArgs().WithBucket(_options.Bucket), ct);
        }
        catch (MinioException ex) when (IsNoSuchBucketPolicy(ex))
        {
            return;
        }

        if (string.IsNullOrWhiteSpace(policy) || !BucketPolicyAllowsAnonymousAccess(policy))
            return;

        _logger.LogWarning(
            "Attachment bucket {Bucket} had a policy granting anonymous access; removing it (SEC-15).",
            _options.Bucket);
        await _client.RemovePolicyAsync(new RemovePolicyArgs().WithBucket(_options.Bucket), ct);

        try
        {
            var after = await _client.GetPolicyAsync(new GetPolicyArgs().WithBucket(_options.Bucket), ct);
            if (!string.IsNullOrWhiteSpace(after) && BucketPolicyAllowsAnonymousAccess(after))
                throw new InvalidOperationException(
                    $"Attachment bucket '{_options.Bucket}' still allows anonymous access after removing its policy.");
        }
        catch (MinioException ex) when (IsNoSuchBucketPolicy(ex))
        {
        }
    }

    private static bool IsNoSuchBucketPolicy(MinioException ex) =>
        string.Equals(ex.Response?.Code, "NoSuchBucketPolicy", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("NoSuchBucketPolicy", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("does not have a bucket policy", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// True when any <c>Allow</c> statement grants a principal of <c>"*"</c> (directly, or inside
    /// <c>AWS</c>/<c>CanonicalUser</c> as a string or array). Unparsable policy JSON is treated as
    /// suspicious only if it textually contains an anonymous principal; otherwise it is left alone.
    /// </summary>
    internal static bool BucketPolicyAllowsAnonymousAccess(string policyJson)
    {
        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(policyJson);
        }
        catch (JsonException)
        {
            return false;
        }

        using (doc)
        {
            if (doc.RootElement.ValueKind != JsonValueKind.Object
                || !TryGetPropertyIgnoreCase(doc.RootElement, "Statement", out var statements))
                return false;

            if (statements.ValueKind == JsonValueKind.Object)
                return StatementAllowsAnonymous(statements);
            if (statements.ValueKind != JsonValueKind.Array)
                return false;
            foreach (var statement in statements.EnumerateArray())
                if (StatementAllowsAnonymous(statement))
                    return true;
            return false;
        }
    }

    private static bool StatementAllowsAnonymous(JsonElement statement)
    {
        if (statement.ValueKind != JsonValueKind.Object)
            return false;
        if (!TryGetPropertyIgnoreCase(statement, "Effect", out var effect)
            || effect.ValueKind != JsonValueKind.String
            || !string.Equals(effect.GetString(), "Allow", StringComparison.OrdinalIgnoreCase))
            return false;

        if (TryGetPropertyIgnoreCase(statement, "Principal", out var principal) && IsAnonymousPrincipal(principal))
            return true;
        // NotPrincipal with Deny is not anonymous access; ignore.
        return false;
    }

    private static bool IsAnonymousPrincipal(JsonElement principal)
    {
        switch (principal.ValueKind)
        {
            case JsonValueKind.String:
                return principal.GetString() == "*";
            case JsonValueKind.Array:
                foreach (var item in principal.EnumerateArray())
                    if (IsAnonymousPrincipal(item))
                        return true;
                return false;
            case JsonValueKind.Object:
                foreach (var prop in principal.EnumerateObject())
                    if (IsAnonymousPrincipal(prop.Value))
                        return true;
                return false;
            default:
                return false;
        }
    }

    private static bool TryGetPropertyIgnoreCase(JsonElement obj, string name, out JsonElement value)
    {
        foreach (var prop in obj.EnumerateObject())
        {
            if (string.Equals(prop.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                value = prop.Value;
                return true;
            }
        }
        value = default;
        return false;
    }

    private void ApplySse(PutObjectArgs args)
    {
        if (_options.UseServerSideEncryption)
            args.WithServerSideEncryption(new SSES3());
    }

    private static string Prefix(Guid attachmentId) => $"attachments/{attachmentId:D}/";

    private static string ObjectName(Guid attachmentId, int chunkIndex) =>
        $"{Prefix(attachmentId)}{chunkIndex:D6}";

    private static string ProfilePhotoObjectName(Guid blobId) => $"profile-photos/{blobId:D}";

    public async Task PutAsync(Guid blobId, Stream ciphertext, long sizeBytes, CancellationToken ct = default)
    {
        await EnsureBucketAsync(ct);
        var args = new PutObjectArgs()
            .WithBucket(_options.Bucket)
            .WithObject(ProfilePhotoObjectName(blobId))
            .WithStreamData(ciphertext)
            .WithObjectSize(sizeBytes)
            .WithContentType("application/octet-stream");
        ApplySse(args);
        await _client.PutObjectAsync(args, ct);
    }

    public async Task GetAsync(Guid blobId, Stream destination, CancellationToken ct = default)
    {
        await EnsureBucketAsync(ct);
        try
        {
            var args = new GetObjectArgs()
                .WithBucket(_options.Bucket)
                .WithObject(ProfilePhotoObjectName(blobId))
                .WithCallbackStream(async (stream, token) => await stream.CopyToAsync(destination, token));
            await _client.GetObjectAsync(args, ct);
        }
        catch (ObjectNotFoundException)
        {
            throw new FileNotFoundException($"Profile photo {blobId} not found in storage.");
        }
    }

    public async Task<long?> GetSizeAsync(Guid blobId, CancellationToken ct = default)
    {
        await EnsureBucketAsync(ct);
        try
        {
            var stat = await _client.StatObjectAsync(
                new StatObjectArgs()
                    .WithBucket(_options.Bucket)
                    .WithObject(ProfilePhotoObjectName(blobId)),
                ct);
            return stat.Size;
        }
        catch (ObjectNotFoundException)
        {
            return null;
        }
    }

    public async Task DeleteAsync(Guid blobId, CancellationToken ct = default)
    {
        await EnsureBucketAsync(ct);
        try
        {
            await _client.RemoveObjectAsync(
                new RemoveObjectArgs()
                    .WithBucket(_options.Bucket)
                    .WithObject(ProfilePhotoObjectName(blobId)),
                ct);
        }
        catch (ObjectNotFoundException)
        {
            // Idempotent delete.
        }
    }
}