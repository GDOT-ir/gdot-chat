using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

[Authorize(Policy = ScopePolicies.Attachments)]
[RequireActiveDevice]
[ApiController]
[Route("v1/attachments")]
public class AttachmentsController : ControllerBase
{
    public const string DownloadTokenHashHeader = "X-Gdot-Download-Token-Hash";
    public const string DownloadTokenHeader = "X-Gdot-Download-Token";

    private readonly IAttachmentService _attachments;
    private readonly AttachmentOptions _options;
    private readonly IAnonymousDownloadRateLimiter _anonLimiter;

    public AttachmentsController(
        IAttachmentService attachments,
        IOptions<AttachmentOptions> options,
        IAnonymousDownloadRateLimiter anonLimiter)
    {
        _attachments = attachments;
        _options = options.Value;
        _anonLimiter = anonLimiter;
    }

    [EnableRateLimiting("attachments-create")]
    [HttpPost]
    public async Task<ActionResult<CreateAttachmentResponse>> CreateAsync(
        [FromBody] CreateAttachmentRequest request,
        CancellationToken ct)
    {
        var tokenHash = Request.Headers[DownloadTokenHashHeader].FirstOrDefault();
        var created = await _attachments.CreateAsync(User.GetDeviceId(), request, tokenHash, ct);
        return Created($"/v1/attachments/{created.AttachmentId}", created);
    }

    [EnableRateLimiting("attachments-chunk-upload")]
    [HttpPut("{attachmentId:guid}/chunks/{index:int}")]
    [DisableRequestSizeLimit]
    public async Task<IActionResult> PutChunkAsync(Guid attachmentId, int index, CancellationToken ct)
    {
        var max = _options.ChunkSizeBytes + AttachmentOptions.GcmTagBytes + 65_536;
        if (ChunkBodySizeGuard.ApplyAndCheck(this, max) is { } rejected)
            return rejected;

        try
        {
            await _attachments.PutChunkAsync(
                User.GetDeviceId(),
                attachmentId,
                index,
                Request.Body,
                Request.ContentLength,
                ct);
            return NoContent();
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            return ChunkBodySizeGuard.ChunkTooLargeResult(this);
        }
    }

    [EnableRateLimiting("attachment-lifecycle")]
    [HttpGet("{attachmentId:guid}")]
    public async Task<ActionResult<AttachmentStatusDto>> GetStatusAsync(
        Guid attachmentId,
        CancellationToken ct) =>
        Ok(await _attachments.GetStatusAsync(User.GetDeviceId(), attachmentId, ct));

    [EnableRateLimiting("attachment-lifecycle")]
    [HttpPost("{attachmentId:guid}/complete")]
    public async Task<IActionResult> CompleteAsync(Guid attachmentId, CancellationToken ct)
    {
        await _attachments.CompleteAsync(User.GetDeviceId(), attachmentId, ct);
        return NoContent();
    }

    [AllowAnonymous]
    [EnableRateLimiting("attachments-chunk-download-anon")]
    [HttpGet("{attachmentId:guid}/chunks/{index:int}/anonymous")]
    public async Task GetAnonymousChunkAsync(Guid attachmentId, int index, CancellationToken ct)
    {
        var token = Request.Headers[DownloadTokenHeader].FirstOrDefault();
        var partitionKey = ProfilePhotoService.TryHashDownloadToken(token, out var hash)
            ? Convert.ToHexString(hash)
            : "invalid:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(attachmentId.ToString("N"))));

        var decision = _anonLimiter.TryAcquireAttachmentChunk(partitionKey);
        if (!decision.Allowed)
        {
            Response.Headers.RetryAfter = decision.RetryAfterSeconds.ToString(CultureInfo.InvariantCulture);
            Response.StatusCode = StatusCodes.Status429TooManyRequests;
            return;
        }

        Response.ContentType = "application/octet-stream";
        Response.Headers.CacheControl = "private, no-store";
        await _attachments.GetAnonymousChunkAsync(attachmentId, index, token, Response.Body, ct);
    }

    [EnableRateLimiting("attachment-lifecycle")]
    [HttpDelete("{attachmentId:guid}")]
    public async Task<IActionResult> DeleteAsync(Guid attachmentId, CancellationToken ct)
    {
        await _attachments.DeleteAsync(User.GetDeviceId(), attachmentId, ct);
        return NoContent();
    }
}
