using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Entities;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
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
    private readonly DbContext _db;
    private readonly GroupMembershipHideHook _hide;

    public TestHooksController(KtForkHook fork, IOptions<IdentityOptions> options, IdentityClock clock, DbContext db, GroupMembershipHideHook hide)
    {
        _hide = hide;
        _fork = fork;
        _options = options.Value;
        _clock = clock;
        _db = db;
    }

    /// <summary>
    /// Simulate a server that withholds membership changes: GET /membership for this viewer stops
    /// at maxEpoch (null resets).
    /// </summary>
    [HttpPost("groups/hide-membership")]
    public IActionResult HideMembership([FromBody] HideMembershipRequest request)
    {
        if (!_options.TestHooksEnabled) return NotFound();
        if (request.MaxEpoch is int max) _hide.Hide(request.GroupId, request.ViewerUserId, max);
        else _hide.Reset(request.GroupId, request.ViewerUserId);
        return NoContent();
    }

    /// <summary>
    /// Simulate a malicious server: put a user into a group's member rows WITHOUT any signed
    /// membership statement (the "ghost member" attack). Clients must refuse to trust it.
    /// </summary>
    [HttpPost("groups/ghost-member")]
    public async Task<IActionResult> GhostMember([FromBody] GhostMemberRequest request, CancellationToken ct)
    {
        if (!_options.TestHooksEnabled) return NotFound();
        var row = await _db.Set<GroupMember>()
            .Where(m => m.GroupId == request.GroupId && m.UserId == request.UserId)
            .OrderByDescending(m => m.LeftAt == null)
            .ThenByDescending(m => m.JoinedAt)
            .ThenByDescending(m => m.Id)
            .FirstOrDefaultAsync(ct);
        if (row is null)
        {
            _db.Set<GroupMember>().Add(new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = request.GroupId,
                UserId = request.UserId,
                Role = GroupMemberRole.Member,
                JoinedAt = DateTimeOffset.UtcNow,
            });
        }
        else
        {
            row.LeftAt = null;
        }
        await _db.SaveChangesAsync(ct);
        return NoContent();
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
public record GhostMemberRequest(Guid GroupId, Guid UserId);
public record HideMembershipRequest(Guid GroupId, Guid ViewerUserId, int? MaxEpoch);
