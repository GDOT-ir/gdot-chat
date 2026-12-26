using GdotChat.Api.Security;
using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Security;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Phase 1 step 8: QR device linking. The QR secret
/// travels in the <c>X-Link-Secret</c> header (base64), never in the URL.
/// </summary>
[ApiController]
[Route("v1/link-sessions")]
public class LinkSessionsController : ControllerBase
{
    public const string SecretHeader = "X-Link-Secret";
    private readonly ILinkSessionService _links;

    public LinkSessionsController(ILinkSessionService links) => _links = links;

    private string? Secret => Request.Headers.TryGetValue(SecretHeader, out var v) ? v.ToString() : null;

    /// <summary>New device (anonymous): open a session with its public keys and bundle.</summary>
    [AllowAnonymous]
    [EnableRateLimiting("link-create")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous new-device QR link session creation.")]
    [HttpPost]
    public async Task<ActionResult<CreateLinkSessionResult>> CreateAsync([FromBody] CreateLinkSessionRequest request, CancellationToken ct) =>
        Created(string.Empty, await _links.CreateAsync(request, ct));

    /// <summary>New device (anonymous) polls: waiting, or the sealed approval (read once).</summary>
    [AllowAnonymous]
    [EnableRateLimiting("link-poll")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous link session result poll gated by link secret.")]
    [HttpGet("{linkId:guid}/result")]
    public async Task<ActionResult<LinkSessionResultDto>> ResultAsync(Guid linkId, CancellationToken ct) =>
        Ok(await _links.GetResultAsync(linkId, Secret, ct));

    /// <summary>Approving (ACTIVE) device after scanning: the new device's keys to check against the QR.</summary>
    [Authorize(Policy = ScopePolicies.Devices)]
    [RequireActiveDevice]
    [EnableRateLimiting("link-session-read")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts")]
    [HttpGet("{linkId:guid}")]
    public async Task<ActionResult<LinkSessionDto>> GetAsync(Guid linkId, CancellationToken ct) =>
        Ok(await _links.GetForApproverAsync(linkId, Secret, ct));

    /// <summary>Approve with a signed list: pending (own DSK) or instant (MIK).</summary>
    [Authorize(Policy = ScopePolicies.Devices)]
    [RequireActiveDevice]
    [EnableRateLimiting("link-session-approve")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts")]
    [HttpPost("{linkId:guid}/approve")]
    public async Task<ActionResult<SubmitDeviceListResult>> ApproveAsync(Guid linkId, [FromBody] ApproveLinkSessionRequest request, CancellationToken ct) =>
        Ok(await _links.ApproveAsync(linkId, request, User.GetUserId(), User.GetDeviceId(), ct));

    /// <summary>Instant with two devices, step 1: this device signs; another own device must co-sign.</summary>
    [Authorize(Policy = ScopePolicies.Devices)]
    [RequireActiveDevice]
    [EnableRateLimiting("link-session-approve")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts")]
    [HttpPost("{linkId:guid}/cosign-draft")]
    public async Task<IActionResult> CosignDraftAsync(Guid linkId, [FromBody] CosignDraftRequest request, CancellationToken ct)
    {
        await _links.SubmitCosignDraftAsync(linkId, request, User.GetUserId(), User.GetDeviceId(), ct);
        return Accepted();
    }

    [Authorize(Policy = ScopePolicies.Devices)]
    [RequireActiveDevice]
    [EnableRateLimiting("link-session-read")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts")]
    [HttpGet("cosign-requests")]
    public async Task<ActionResult<IReadOnlyList<CosignRequestDto>>> CosignRequestsAsync(CancellationToken ct) =>
        Ok(await _links.ListCosignRequestsAsync(User.GetUserId(), User.GetDeviceId(), ct));

    /// <summary>Instant with two devices, step 2: the second device's signature → DSK2 list.</summary>
    [Authorize(Policy = ScopePolicies.Devices)]
    [RequireActiveDevice]
    [EnableRateLimiting("link-session-approve")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts")]
    [HttpPost("{linkId:guid}/cosign")]
    public async Task<ActionResult<SubmitDeviceListResult>> CosignAsync(Guid linkId, [FromBody] CosignRequest request, CancellationToken ct) =>
        Ok(await _links.CosignAsync(linkId, request, User.GetUserId(), User.GetDeviceId(), ct));
}
