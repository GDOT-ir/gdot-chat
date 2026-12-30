using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Dedicated encrypted profile-photo endpoints.
/// Stores at most one opaque ciphertext blob per user; downloads require a signed-in active device.
/// </summary>
[Authorize(Policy = ScopePolicies.Attachments)]
[RequireActiveDevice]
[ApiController]
[Route("v1/profile-photos")]
public sealed class ProfilePhotosController : ControllerBase
{
    public const string PreviousBlobIdHeader = "X-Gdot-Previous-Blob-Id";

    private readonly IProfilePhotoService _photos;
    private readonly ProfilePhotoOptions _options;

    public ProfilePhotosController(
        IProfilePhotoService photos,
        IOptions<ProfilePhotoOptions> options)
    {
        _photos = photos;
        _options = options.Value;
    }

    [EnableRateLimiting("profile-photo-upload")]
    // Declarative cap = the 2 MiB global body cap; the configured MaxBlobBytes is enforced at runtime by ChunkBodySizeGuard.
    [RequestSizeLimit(GlobalRequestBodySizeMiddleware.GlobalMaxRequestBodyBytes)]
    [HttpPut("{blobId:guid}")]
    public async Task<IActionResult> PutAsync(Guid blobId, CancellationToken ct)
    {
        var max = _options.MaxBlobBytes > 0 ? _options.MaxBlobBytes : ProfilePhotoOptions.DefaultMaxBlobBytes;
        if (ChunkBodySizeGuard.ApplyAndCheck(this, max) is { } rejected)
            return rejected;

        var previous = Request.Headers[PreviousBlobIdHeader].FirstOrDefault();
        try
        {
            var res = await _photos.PutAsync(
                User.GetUserId(),
                User.GetDeviceId(),
                blobId,
                previous,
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

    [EnableRateLimiting("profile-photo-download")]
    [HttpGet("{blobId:guid}")]
    public async Task GetAsync(Guid blobId, CancellationToken ct)
    {
        var info = await _photos.GetInfoAsync(blobId, ct);
        Response.StatusCode = StatusCodes.Status200OK;
        Response.ContentType = "application/octet-stream";
        Response.ContentLength = info.SizeBytes;
        Response.Headers.CacheControl = "private, max-age=86400";
        await _photos.StreamAsync(blobId, Response.Body, ct);
    }
}
