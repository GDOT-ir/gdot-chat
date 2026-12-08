using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Exceptions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>Read-only key-transparency log (Phase 1 step 5). There is deliberately no write or delete route.</summary>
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

    [HttpGet("head")]
    public async Task<ActionResult<KtTreeHeadDto>> HeadAsync(CancellationToken ct)
    {
        return Ok(await _kt.GetHeadAsync(User.GetUserId(), ct));
    }

    [HttpGet("inclusion")]
    public async Task<ActionResult<KtInclusionDto>> InclusionAsync(
        [FromQuery] Guid userId,
        [FromQuery] long version,
        [FromQuery] long? treeSize,
        CancellationToken ct)
    {
        return Ok(await _kt.GetInclusionAsync(User.GetUserId(), userId, version, treeSize, ct));
    }

    [HttpGet("consistency")]
    public async Task<ActionResult<KtConsistencyDto>> ConsistencyAsync([FromQuery] long from, [FromQuery] long to, CancellationToken ct)
    {
        return Ok(await _kt.GetConsistencyAsync(User.GetUserId(), from, to, ct));
    }

    /// <summary>Convenience for operators/dev: the key the app must pin. Clients must NOT trust it from here.</summary>
    [AllowAnonymous]
    [HttpGet("public-key")]
    public ActionResult<KtPublicKeyDto> PublicKey()
    {
        return Ok(new KtPublicKeyDto(Convert.ToBase64String(_signer.PublicKey)));
    }
}
