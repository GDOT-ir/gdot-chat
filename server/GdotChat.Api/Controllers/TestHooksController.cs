using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Application.Transparency;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Test-only hooks. 404 unless the environment is Testing AND GDOT_TEST_HOOKS=1
/// (IdentityOptions.TestHooksEnabled is computed from both in Program.cs; it cannot be set by config).
/// </summary>
[AllowAnonymous]
[ApiController]
[Route("v1/test-hooks")]
public class TestHooksController : ControllerBase
{
    private readonly KtForkHook _fork;
    private readonly IdentityOptions _options;
    private readonly IdentityClock _clock;

    public TestHooksController(KtForkHook fork, IOptions<IdentityOptions> options, IdentityClock clock)
    {
        _fork = fork;
        _options = options.Value;
        _clock = clock;
    }

    /// <summary>
    /// Move the identity clock (pending activation, issuedAt freshness, link expiry) by an absolute
    /// offset from real time. JWT / refresh lifetimes keep the real clock.
    /// </summary>
    [HttpPost("clock")]
    public IActionResult SetClock([FromBody] ClockOffsetRequest request)
    {
        if (!_options.TestHooksEnabled) return NotFound();
        _clock.SetOffset(request.OffsetMs);
        return Ok(new { offsetMs = _clock.OffsetMs, nowMs = _clock.NowMs });
    }

    /// <summary>Serve each listed viewer its own split view of the KT log (forkKtLog()).</summary>
    [HttpPost("kt/fork")]
    public IActionResult Fork([FromBody] KtForkRequest request)
    {
        if (!_options.TestHooksEnabled) return NotFound();
        _fork.Fork(request.ViewerUserIds ?? []);
        return NoContent();
    }

    [HttpPost("kt/unfork")]
    public IActionResult Unfork([FromBody] KtForkRequest request)
    {
        if (!_options.TestHooksEnabled) return NotFound();
        _fork.Reset(request.ViewerUserIds ?? []);
        return NoContent();
    }
}

public record ClockOffsetRequest(long OffsetMs);
