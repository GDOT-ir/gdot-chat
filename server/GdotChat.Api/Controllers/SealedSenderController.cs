using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Exceptions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Round 6 Part 6a: Sealed Sender certificate issuance, anonymous 1:1 &amp; group delivery,
/// and anonymous one-time-token attachment uploads.
/// </summary>
[ApiController]
[Route("v1/sealed")]
public sealed class SealedSenderController : ControllerBase
{
    public const string UploadTokenHeader = "X-Gdot-Upload-Token";

    private readonly ISealedSenderService _sealedSender;
    private readonly IAttachmentService _attachments;
    private readonly AttachmentOptions _attachmentOptions;
    private readonly SealedSenderOptions _sealedOptions;

    public SealedSenderController(
        ISealedSenderService sealedSender,
        IAttachmentService attachments,
        IOptions<AttachmentOptions> attachmentOptions,
        IOptions<SealedSenderOptions> sealedOptions)
    {
        _sealedSender = sealedSender;
        _attachments = attachments;
        _attachmentOptions = attachmentOptions.Value;
        _sealedOptions = sealedOptions.Value;
    }

    private void EnsureEnabled()
    {
        if (!_sealedOptions.Enabled)
            throw new InvalidMessageRequestException("Sealed sender is disabled on this server");
    }

    [Authorize(Policy = ScopePolicies.Messages)]
    [RequireActiveDevice]
    [EnableRateLimiting("sealed-cert")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts")]
    [HttpGet("sender-certificate")]
    [HttpGet("/v1/sealed-sender/certificate")]
    public async Task<ActionResult<SenderCertificateDto>> GetSenderCertificateAsync(CancellationToken ct)
    {
        EnsureEnabled();
        var dto = await _sealedSender.IssueCertificateAsync(User.GetUserId(), User.GetDeviceId(), ct);
        Response.Headers.CacheControl = "no-store";
        return Ok(dto);
    }

    [AllowAnonymous]
    [EnableRateLimiting("sealed-send-ip")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous sealed sender submission gated by DeliveryAccessKey.")]
    [HttpPost("messages")]
    public async Task<ActionResult<SendMessageResponse>> SendSealedMessageAsync(
        [FromBody] SendSealedMessageRequest request,
        CancellationToken ct)
    {
        EnsureEnabled();
        var envelopeId = await _sealedSender.SendSealedMessageAsync(request, ct);
        return Created(string.Empty, new SendMessageResponse(envelopeId));
    }

    [AllowAnonymous]
    [EnableRateLimiting("sealed-group-send-ip")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, AccessKey = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous sealed group submission gated by group DeliveryAccessKey.")]
    [HttpPost("groups/{groupId:guid}/messages")]
    public async Task<ActionResult<SendSealedGroupMessageResponse>> SendSealedGroupMessageAsync(
        Guid groupId,
        [FromBody] SendSealedGroupMessageRequest request,
        CancellationToken ct)
    {
        EnsureEnabled();
        var res = await _sealedSender.SendSealedGroupMessageAsync(groupId, request, ct);
        return Created(string.Empty, res);
    }

    [Authorize(Policy = ScopePolicies.Attachments)]
    [RequireActiveDevice]
    [EnableRateLimiting("sealed-upload-token")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts")]
    [HttpPost("attachments/upload-token")]
    public async Task<ActionResult<IssueUploadTokenResponse>> IssueUploadTokenAsync(
        [FromBody] IssueUploadTokenRequest request,
        CancellationToken ct)
    {
        EnsureEnabled();
        var res = await _attachments.IssueAnonymousUploadTokenAsync(
            User.GetUserId(),
            User.GetDeviceId(),
            request,
            ct);
        Response.Headers.CacheControl = "no-store";
        return Ok(res);
    }

    [AllowAnonymous]
    [EnableRateLimiting("sealed-attachments-ip")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous upload gated by short-lived upload token.")]
    [HttpPost("attachments")]
    public async Task<ActionResult<CreateAttachmentResponse>> CreateAnonymousAttachmentAsync(
        [FromBody] CreateAttachmentRequest request,
        CancellationToken ct)
    {
        EnsureEnabled();
        var token = RequireUploadTokenHeader();
        var downloadTokenHash = Request.Headers[AttachmentsController.DownloadTokenHashHeader].FirstOrDefault();
        var created = await _attachments.CreateAnonymousAsync(token, request, downloadTokenHash, ct);
        return Created(string.Empty, created);
    }

    [AllowAnonymous]
    [EnableRateLimiting("sealed-attachments-ip")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous upload status gated by upload token.")]
    [HttpGet("attachments/{attachmentId:guid}")]
    public async Task<ActionResult<AttachmentStatusDto>> GetAnonymousAttachmentStatusAsync(
        Guid attachmentId,
        CancellationToken ct)
    {
        EnsureEnabled();
        var token = RequireUploadTokenHeader();
        Response.Headers.CacheControl = "no-store";
        return Ok(await _attachments.GetAnonymousStatusAsync(token, attachmentId, ct));
    }

    [AllowAnonymous]
    [EnableRateLimiting("sealed-attachments-ip")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous chunk upload gated by upload token and chunk byte cap.")]
    [HttpPut("attachments/{attachmentId:guid}/chunks/{index:int}")]
    [DisableRequestSizeLimit]
    public async Task<IActionResult> PutAnonymousChunkAsync(
        Guid attachmentId,
        int index,
        CancellationToken ct)
    {
        EnsureEnabled();
        var max = _attachmentOptions.ChunkSizeBytes + AttachmentOptions.GcmTagBytes + 65_536;
        if (ChunkBodySizeGuard.ApplyAndCheck(this, max) is { } rejected)
            return rejected;

        var token = RequireUploadTokenHeader();
        try
        {
            await _attachments.PutAnonymousChunkAsync(
                token,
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

    [AllowAnonymous]
    [EnableRateLimiting("sealed-attachments-ip")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous upload completion gated by upload token.")]
    [HttpPost("attachments/{attachmentId:guid}/complete")]
    public async Task<IActionResult> CompleteAnonymousAttachmentAsync(
        Guid attachmentId,
        CancellationToken ct)
    {
        EnsureEnabled();
        var token = RequireUploadTokenHeader();
        await _attachments.CompleteAnonymousAsync(token, attachmentId, ct);
        return NoContent();
    }

    [AllowAnonymous]
    [EnableRateLimiting("sealed-attachments-ip")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, AccessKey = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous upload cancel gated by upload token.")]
    [HttpDelete("attachments/{attachmentId:guid}")]
    public async Task<IActionResult> DeleteAnonymousAttachmentAsync(
        Guid attachmentId,
        CancellationToken ct)
    {
        EnsureEnabled();
        var token = RequireUploadTokenHeader();
        await _attachments.DeleteAnonymousAsync(token, attachmentId, ct);
        return NoContent();
    }

    private string RequireUploadTokenHeader()
    {
        if (!Request.Headers.TryGetValue(UploadTokenHeader, out var vals))
            throw new InvalidUploadTokenException();
        var token = vals.ToString().Trim();
        if (string.IsNullOrEmpty(token))
            throw new InvalidUploadTokenException();
        return token;
    }
}
