using GdotChat.Api.Security;
using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using GdotChat.Application.Transparency;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>Key-transparency log + witness checkpoints (Phase 1 step 5 + Round 6 Part 6b).</summary>
[Authorize(Policy = ScopePolicies.Users)]
[ApiController]
[Route("v1/kt")]
public class KtController : ControllerBase
{
    private readonly IKtService _kt;
    private readonly IKtSigner _signer;
    private readonly IdentityOptions _options;

    public KtController(IKtService kt, IKtSigner signer, IOptions<IdentityOptions> options)
    {
        _kt = kt;
        _signer = signer;
        _options = options.Value;
    }

    [EnableRateLimiting("kt-read")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork")]
    [HttpGet("head")]
    public async Task<ActionResult<KtTreeHeadDto>> HeadAsync(CancellationToken ct)
    {
        return Ok(await _kt.GetHeadAsync(User.GetUserId(), ct));
    }

    /// <summary>Round 6 Part 6b: signed tree head bundled with all verified witness cosignatures.</summary>
    [EnableRateLimiting("kt-read")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork")]
    [HttpGet("checkpoint")]
    public async Task<ActionResult<KtCheckpointDto>> CheckpointAsync(CancellationToken ct)
    {
        return Ok(await _kt.GetCheckpointAsync(User.GetUserId(), ct));
    }

    [EnableRateLimiting("kt-read")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork")]
    [HttpGet("inclusion")]
    public async Task<ActionResult<KtInclusionDto>> InclusionAsync(
        [FromQuery] Guid userId,
        [FromQuery] long version,
        [FromQuery] long? treeSize,
        CancellationToken ct)
    {
        return Ok(await _kt.GetInclusionAsync(User.GetUserId(), userId, version, treeSize, ct));
    }

    [EnableRateLimiting("kt-read")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork")]
    [HttpGet("consistency")]
    public async Task<ActionResult<KtConsistencyDto>> ConsistencyAsync([FromQuery] long from, [FromQuery] long to, CancellationToken ct)
    {
        return Ok(await _kt.GetConsistencyAsync(User.GetUserId(), from, to, ct));
    }

    /// <summary>
    /// Round 6 Part 6b: accept a witness cosignature (gdot/kt-witness/v1). Authenticated
    /// cryptographically by the witness's Ed25519 signature against configured Kt:Witnesses.
    /// </summary>
    [AllowAnonymous]
    [EnableRateLimiting("kt-witness")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork", Reason = "Public witness submission verified by Ed25519 signature against Kt:Witnesses.")]
    [HttpPost("/v1/witnesses/cosignatures")]
    public async Task<ActionResult<KtWitnessCosignatureDto>> SubmitCosignatureAsync(
        [FromBody] SubmitKtCosignatureRequest request,
        CancellationToken ct)
    {
        return Ok(await _kt.SubmitCosignatureAsync(request, ct));
    }

    /// <summary>Public STH for standalone witnesses (no user PII; purely cryptographic commitment).</summary>
    [AllowAnonymous]
    [EnableRateLimiting("kt-public")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork", Reason = "Public signed KT tree head for cross-server pinning.")]
    [HttpGet("public-head")]
    public async Task<ActionResult<KtTreeHeadDto>> PublicHeadAsync(CancellationToken ct)
    {
        return Ok(await _kt.GetPublicHeadAsync(ct));
    }

    /// <summary>Public consistency proof for standalone witnesses.</summary>
    [AllowAnonymous]
    [EnableRateLimiting("kt-public")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork", Reason = "Public KT consistency proof.")]
    [HttpGet("public-consistency")]
    public async Task<ActionResult<KtConsistencyDto>> PublicConsistencyAsync([FromQuery] long from, [FromQuery] long to, CancellationToken ct)
    {
        return Ok(await _kt.GetPublicConsistencyAsync(from, to, ct));
    }

    /// <summary>Convenience for operators/dev: the key the app must pin. Clients must NOT trust it from here.</summary>
    [AllowAnonymous]
    [EnableRateLimiting("kt-public")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Checkpoint_BundlesVerifiedCosignatures_RejectsInvalidAndUnknown_AndOmitsOnFork", Reason = "Public KT signing key discovery.")]
    [HttpGet("public-key")]
    public ActionResult<KtPublicKeyDto> PublicKey()
    {
        return Ok(new KtPublicKeyDto(Convert.ToBase64String(_signer.PublicKey)));
    }
}
