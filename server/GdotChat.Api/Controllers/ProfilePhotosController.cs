using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Api.Security;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Dedicated encrypted profile-photo endpoints.
/// Stores at most one opaque ciphertext blob per user; the profile key never leaves client devices.
/// Uploads and deletes require a signed-in active device.
/// Same-server downloads are anonymous and gated by a client-generated 32-byte capability token
/// whose SHA-256 hash is stored at upload time.
/// </summary>
[Authorize(Policy = ScopePolicies.Attachments)]
[RequireActiveDevice]
[ApiController]
[Route("v1/profile-photos")]
public sealed class ProfilePhotosController : ControllerBase
{
    public const string PreviousBlobIdHeader = "X-Gdot-Previous-Blob-Id";
    public const string DownloadTokenHashHeader = "X-Gdot-Download-Token-Hash";
    public const string DownloadTokenHeader = "X-Gdot-Download-Token";

    private readonly IProfilePhotoService _photos;
    private readonly ProfilePhotoOptions _options;
    private readonly IAnonymousDownloadRateLimiter _anonLimiter;

    public ProfilePhotosController(
        IProfilePhotoService photos,
        IOptions<ProfilePhotoOptions> options,
        IAnonymousDownloadRateLimiter anonLimiter)
    {
        _photos = photos;
        _options = options.Value;
        _anonLimiter = anonLimiter;
    }

    [EnableRateLimiting("profile-photo-upload")]
    [RequestSizeLimit(ProfilePhotoOptions.DefaultMaxBlobBytes + 1024)]
    [HttpPut("{blobId:guid}")]
    public async Task<IActionResult> PutAsync(Guid blobId, CancellationToken ct)
    {
        var max = _options.MaxBlobBytes > 0 ? _options.MaxBlobBytes : ProfilePhotoOptions.DefaultMaxBlobBytes;
        if (ChunkBodySizeGuard.ApplyAndCheck(this, max) is { } rejected)
            return rejected;

        var previous = Request.Headers[PreviousBlobIdHeader].FirstOrDefault();
        var tokenHash = Request.Headers[DownloadTokenHashHeader].FirstOrDefault();
        try
        {
            var res = await _photos.PutAsync(
                User.GetUserId(),
                User.GetDeviceId(),
                blobId,
                previous,
                tokenHash,
                Request.Body,
                Request.ContentLength,
                ct);
            return Ok(res);
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            return ChunkBodySizeGuard.ChunkTooLargeResult(this);
        }
    }

    [EnableRateLimiting("profile-photo-delete")]
    [HttpDelete]
    public async Task<IActionResult> DeleteAsync(CancellationToken ct)
    {
        await _photos.DeleteAsync(User.GetUserId(), User.GetDeviceId(), ct);
        return NoContent();
    }

    [AllowAnonymous]
    [EnableRateLimiting("profile-photo-download-anon")]
    [HttpGet("{blobId:guid}/anonymous")]
    public async Task GetAnonymousAsync(Guid blobId, CancellationToken ct)
    {
        var token = Request.Headers[DownloadTokenHeader].FirstOrDefault();
        var partitionKey = ProfilePhotoService.TryHashDownloadToken(token, out var hash)
            ? Convert.ToHexString(hash)
            : "invalid:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(blobId.ToString("N"))));

        var decision = _anonLimiter.TryAcquireProfilePhoto(partitionKey);
        if (!decision.Allowed)
        {
            Response.Headers.RetryAfter = decision.RetryAfterSeconds.ToString(CultureInfo.InvariantCulture);
            Response.StatusCode = StatusCodes.Status429TooManyRequests;
            return;
        }

        // Set before the lookup so the 404 (missing blob / missing / wrong token) is also never cached.
        Response.Headers.CacheControl = "private, no-store";
        var info = await _photos.GetAnonymousInfoAsync(blobId, token, ct);
        Response.StatusCode = StatusCodes.Status200OK;
        Response.ContentType = "application/octet-stream";
        Response.ContentLength = info.SizeBytes;
        await _photos.StreamAsync(blobId, Response.Body, ct);
    }
}
