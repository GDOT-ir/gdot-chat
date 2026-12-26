using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Phase 3 round 1b — encrypted chat-history segments between two devices of the same account.
/// Every endpoint needs an active device (a pending device can neither send nor receive history).
/// </summary>
[Authorize(Policy = ScopePolicies.Attachments)]
[ApiController]
[RequireActiveDevice]
[Route("v1/history-blobs")]
public class HistoryBlobsController : ControllerBase
{
    private readonly IHistoryBlobService _blobs;
    private readonly HistoryBlobOptions _options;

    public HistoryBlobsController(IHistoryBlobService blobs, IOptions<HistoryBlobOptions> options)
    {
        _blobs = blobs;
        _options = options.Value;
    }

    [EnableRateLimiting("history-create")]
    [HttpPost]
    public async Task<ActionResult<CreateHistoryBlobResponse>> CreateAsync([FromBody] CreateHistoryBlobRequest request, CancellationToken ct)
    {
        var created = await _blobs.CreateAsync(User.GetDeviceId(), request, ct);
        return Created(string.Empty, created);
    }

    [EnableRateLimiting("history-chunk")]
    [HttpPut("{blobId:guid}/chunks/{index:int}")]
    [DisableRequestSizeLimit]
    public async Task<IActionResult> PutChunkAsync(Guid blobId, int index, CancellationToken ct)
    {
        var max = _options.ChunkSizeBytes + 65_536;
        if (ChunkBodySizeGuard.ApplyAndCheck(this, max) is { } rejected)
            return rejected;

        try
        {
            await _blobs.PutChunkAsync(User.GetDeviceId(), blobId, index, Request.Body, Request.ContentLength, ct);
            return NoContent();
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            return ChunkBodySizeGuard.ChunkTooLargeResult(this);
        }
    }

    [EnableRateLimiting("history-blob-lifecycle")]
    [HttpPost("{blobId:guid}/complete")]
    public async Task<IActionResult> CompleteAsync(Guid blobId, CancellationToken ct)
    {
        await _blobs.CompleteAsync(User.GetDeviceId(), blobId, ct);
        return NoContent();
    }

    [EnableRateLimiting("history-chunk")]
    [HttpGet("{blobId:guid}/chunks/{index:int}")]
    public async Task GetChunkAsync(Guid blobId, int index, CancellationToken ct)
    {
        Response.ContentType = "application/octet-stream";
        await _blobs.GetChunkAsync(User.GetDeviceId(), blobId, index, Response.Body, ct);
    }

    [EnableRateLimiting("history-blob-lifecycle")]
    [HttpPost("{blobId:guid}/download-complete")]
    public async Task<IActionResult> DownloadCompleteAsync(Guid blobId, CancellationToken ct)
    {
        await _blobs.DownloadCompleteAsync(User.GetDeviceId(), blobId, ct);
        return NoContent();
    }

    [EnableRateLimiting("history-blob-lifecycle")]
    [HttpDelete("{blobId:guid}")]
    public async Task<IActionResult> DeleteAsync(Guid blobId, CancellationToken ct)
    {
        await _blobs.DeleteAsync(User.GetDeviceId(), blobId, ct);
        return NoContent();
    }
}
