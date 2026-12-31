using System.Security.Cryptography;
using GdotChat.Application.SealedSender;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

/// <summary>
/// Dedicated encrypted profile-photo storage service.
/// Reuses <see cref="IProfilePhotoStorage"/> (single object at chunk index 0) and
/// <see cref="PendingObjectDeletion"/> for durable cleanup, without attachment recipient
/// tracking or 7-day auto-expiry.
/// </summary>
public sealed class ProfilePhotoService : IProfilePhotoService
{
    private readonly DbContext _db;
    private readonly IProfilePhotoStorage _storage;
    private readonly ProfilePhotoOptions _options;
    private readonly IFederationSigner? _federationSigner;
    private readonly IOptionsMonitor<FederationOptions>? _federationOptions;
    private readonly IdentityClock _clock;
    private readonly ILogger<ProfilePhotoService> _logger;

    public ProfilePhotoService(
        DbContext db,
        IProfilePhotoStorage storage,
        IOptions<ProfilePhotoOptions> options,
        ILogger<ProfilePhotoService> logger,
        IdentityClock? clock = null,
        IFederationSigner? federationSigner = null,
        IOptionsMonitor<FederationOptions>? federationOptions = null)
    {
        _db = db;
        _storage = storage;
        _options = options.Value;
        _logger = logger;
        _clock = clock ?? IdentityClock.System;
        _federationSigner = federationSigner;
        _federationOptions = federationOptions;
    }

    public async Task<UploadProfilePhotoResponse> PutAsync(
        Guid userId,
        Guid deviceId,
        Guid blobId,
        string? previousBlobIdHeader,
        string? downloadTokenHashHeader,
        Stream body,
        long? contentLength,
        CancellationToken ct = default)
    {
        if (blobId == Guid.Empty)
            throw new InvalidAttachmentRequestException("blobId must be a non-empty UUID");

        var downloadTokenHash = ParseDownloadTokenHash(downloadTokenHashHeader);

        var maxBytes = _options.MaxBlobBytes > 0 ? _options.MaxBlobBytes : ProfilePhotoOptions.DefaultMaxBlobBytes;
        if (contentLength is long cl)
        {
            if (cl < ProfilePhotoOptions.MinBlobBytes)
                throw new InvalidAttachmentRequestException("Profile photo payload is too small");
            if (cl > maxBytes)
                throw new AttachmentTooLargeException();
        }

        // Read bounded ciphertext into memory (at most ~256 KiB) so exact size is verified before writing to storage.
        var bytes = await ReadBoundedAsync(body, maxBytes, ct);
        if (bytes.Length < ProfilePhotoOptions.MinBlobBytes)
            throw new InvalidAttachmentRequestException("Profile photo payload is too small");

        // Reject reuse of an existing blobId across users (or attachments/history blobs).
        var idTakenByOther = await _db.Set<ProfilePhoto>()
            .AsNoTracking()
            .AnyAsync(p => p.Id == blobId && p.UserId != userId, ct);
        if (idTakenByOther)
            throw new AttachmentConflictException("blobId is already in use");

        var existing = await _db.Set<ProfilePhoto>()
            .FirstOrDefaultAsync(p => p.UserId == userId, ct);

        if (!string.IsNullOrWhiteSpace(previousBlobIdHeader))
        {
            var trimmed = previousBlobIdHeader.Trim();
            if (string.Equals(trimmed, "none", StringComparison.OrdinalIgnoreCase))
            {
                if (existing is not null)
                    throw new AttachmentConflictException("Profile photo was updated by another device");
            }
            else if (Guid.TryParse(trimmed, out var expectedPrev))
            {
                if (existing is null || existing.Id != expectedPrev)
                    throw new AttachmentConflictException("Profile photo was updated by another device");
            }
            else
            {
                throw new InvalidAttachmentRequestException("Invalid X-Gdot-Previous-Blob-Id header");
            }
        }

        if (existing is not null && existing.Id == blobId)
            throw new AttachmentConflictException("blobId must be fresh for every upload");

        // Write new ciphertext object first so a storage failure never deletes the old photo.
        using (var ms = new MemoryStream(bytes, writable: false))
        {
            await _storage.PutAsync(blobId, ms, bytes.Length, ct);
        }

        var now = _clock.UtcNow;
        var previousId = existing?.Id;

        try
        {
            if (existing is not null)
                _db.Set<ProfilePhoto>().Remove(existing);

            var next = new ProfilePhoto
            {
                Id = blobId,
                UserId = userId,
                UploadedByDeviceId = deviceId,
                SizeBytes = bytes.Length,
                DownloadTokenHash = downloadTokenHash,
                CreatedAt = now,
                UpdatedAt = now,
            };
            _db.Set<ProfilePhoto>().Add(next);
            await _db.SaveChangesAsync(ct);
        }
        catch (DbUpdateConcurrencyException)
        {
            await TryRollbackOwnBlobAsync(blobId, userId, ct);
            throw new AttachmentConflictException("Profile photo was modified concurrently");
        }
        catch (DbUpdateException ex) when (IsUniqueConstraintViolation(ex))
        {
            await TryRollbackOwnBlobAsync(blobId, userId, ct);
            throw new AttachmentConflictException("Profile photo conflict; retry with a fresh blobId");
        }
        catch
        {
            await TryRollbackOwnBlobAsync(blobId, userId, ct);
            throw;
        }

        if (previousId is Guid oldId)
        {
            await DeleteOldBlobOrEnqueueAsync(oldId, "profile_photo_replace", now, ct);
        }

        var federationToken = _federationSigner is { IsConfigured: true }
            ? FederationAttachmentToken.Compute(_federationSigner, blobId)
            : null;
        string? federationDomain = null;
        if (federationToken is not null
            && _federationOptions?.CurrentValue is { Enabled: true } fedOpts
            && FederationDomain.TryNormalize(fedOpts.ServerDomain, out var normalizedDomain))
        {
            federationDomain = normalizedDomain;
        }

        return new UploadProfilePhotoResponse(blobId, bytes.Length, now, federationToken, federationDomain);
    }

    public async Task DeleteAsync(Guid userId, Guid deviceId, CancellationToken ct = default)
    {
        var existing = await _db.Set<ProfilePhoto>()
            .FirstOrDefaultAsync(p => p.UserId == userId, ct);
        if (existing is null)
            return;

        var oldId = existing.Id;
        var now = _clock.UtcNow;
        _db.Set<ProfilePhoto>().Remove(existing);
        await _db.SaveChangesAsync(ct);

        await DeleteOldBlobOrEnqueueAsync(oldId, "profile_photo_delete", now, ct);
    }

    public async Task<ProfilePhotoDownloadResult> GetAnonymousInfoAsync(
        Guid blobId,
        string? downloadTokenHeader,
        CancellationToken ct = default)
    {
        if (!TryHashDownloadToken(downloadTokenHeader, out var candidateHash))
            throw new AttachmentNotFoundException();

        var row = await _db.Set<ProfilePhoto>()
            .AsNoTracking()
            .FirstOrDefaultAsync(p => p.Id == blobId, ct);
        if (row is null || !SenderCertCodec.FixedTimeHashEquals(row.DownloadTokenHash, candidateHash))
            throw new AttachmentNotFoundException();

        return new ProfilePhotoDownloadResult(row.Id, row.SizeBytes);
    }

    private static byte[] ParseDownloadTokenHash(string? header)
    {
        if (string.IsNullOrWhiteSpace(header))
            throw new InvalidAttachmentRequestException("X-Gdot-Download-Token-Hash header is required");
        byte[] decoded;
        try { decoded = Convert.FromBase64String(header.Trim()); }
        catch (FormatException)
        {
            throw new InvalidAttachmentRequestException("X-Gdot-Download-Token-Hash must be valid base64");
        }
        if (decoded.Length != 32)
            throw new InvalidAttachmentRequestException("X-Gdot-Download-Token-Hash must decode to exactly 32 bytes");
        return decoded;
    }

    public static bool TryHashDownloadToken(string? header, out byte[] hash)
    {
        hash = Array.Empty<byte>();
        if (string.IsNullOrWhiteSpace(header))
            return false;
        byte[] raw;
        try { raw = Convert.FromBase64String(header.Trim()); }
        catch (FormatException) { return false; }
        if (raw.Length != 32)
            return false;
        hash = SHA256.HashData(raw);
        return true;
    }

    public async Task StreamAsync(Guid blobId, Stream destination, CancellationToken ct = default)
    {
        try
        {
            await _storage.GetAsync(blobId, destination, ct);
        }
        catch (FileNotFoundException)
        {
            throw new AttachmentNotFoundException();
        }
    }

    private static async Task<byte[]> ReadBoundedAsync(Stream body, long maxBytes, CancellationToken ct)
    {
        using var ms = new MemoryStream();
        var buffer = new byte[16 * 1024];
        long total = 0;
        while (true)
        {
            var read = await body.ReadAsync(buffer, ct);
            if (read == 0)
                break;
            total += read;
            if (total > maxBytes)
                throw new AttachmentTooLargeException();
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }

    private async Task TryDeleteStorageBestEffortAsync(Guid blobId, CancellationToken ct)
    {
        try
        {
            await _storage.DeleteAsync(blobId, ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to clean up newly written profile photo blob {BlobId}", blobId);
        }
    }

    private async Task DeleteOldBlobOrEnqueueAsync(Guid oldId, string reason, DateTimeOffset now, CancellationToken ct)
    {
        try
        {
            await _storage.DeleteAsync(oldId, ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Immediate delete of old profile photo blob {BlobId} failed; enqueuing durable retry", oldId);
            var alreadyQueued = await _db.Set<PendingObjectDeletion>()
                .AsNoTracking()
                .AnyAsync(p => p.ObjectId == oldId, ct);
            if (!alreadyQueued)
            {
                _db.Set<PendingObjectDeletion>().Add(new PendingObjectDeletion
                {
                    Id = Guid.NewGuid(),
                    ObjectId = oldId,
                    ChunkCount = 1,
                    Reason = reason,
                    CreatedAt = now,
                    Attempts = 0,
                    NextRetryAt = now,
                    LastError = null,
                });
                await _db.SaveChangesAsync(ct);
            }
        }
    }
    private async Task TryRollbackOwnBlobAsync(Guid blobId, Guid userId, CancellationToken ct)
    {
        var stillReferenced = await _db.Set<ProfilePhoto>()
            .AsNoTracking()
            .AnyAsync(p => p.Id == blobId, ct);
        if (!stillReferenced)
            await TryDeleteStorageBestEffortAsync(blobId, ct);
    }

    private static bool IsUniqueConstraintViolation(DbUpdateException ex)
    {
        var msg = ex.InnerException?.Message ?? ex.Message;
        return msg.Contains("23505", StringComparison.Ordinal)
            || msg.Contains("duplicate key", StringComparison.OrdinalIgnoreCase)
            || msg.Contains("UNIQUE constraint failed", StringComparison.OrdinalIgnoreCase);
    }
}
