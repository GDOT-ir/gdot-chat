using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Private online/last-active status endpoints backed by the locked-down InsPIRe C2+ PIR sidecar.
/// Fail-closed: requires a full session token (scope:session); notify-only tokens receive 403.
/// </summary>
[Authorize(Policy = ScopePolicies.Session)]
[ApiController]
[Route("v1/status")]
public sealed class PirStatusController : ControllerBase
{
    private const int SlotBytes = 32;
    private const int MaxSessionKeyBytes = 128 * 1024;
    private const int MaxQueryBodyBytes = 512 * 1024;
    private readonly IPirSidecarClient _sidecar;
    private readonly IPirSlotRegistry _slots;
    private readonly PirStatusRateLimiter _limiter;
    private readonly IOptionsMonitor<PirStatusOptions> _options;

    public PirStatusController(
        IPirSidecarClient sidecar,
        IPirSlotRegistry slots,
        PirStatusRateLimiter limiter,
        IOptionsMonitor<PirStatusOptions> options)
    {
        _sidecar = sidecar;
        _slots = slots;
        _limiter = limiter;
        _options = options;
    }

    private string GetSessionKeyId()
    {
        var userId = User.GetUserId();
        var deviceId = User.GetDeviceId();
        if (deviceId == Guid.Empty)
            throw new UnauthorizedAccessException();
        return $"{userId:N}:{deviceId}";
    }

    // Fail closed: session keys are per device; never fall back to a key shared by all of a user's devices.
    private bool HasValidDeviceClaim()
    {
        try
        {
            _ = GetSessionKeyId();
            return true;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
        catch (FormatException)
        {
            return false;
        }
    }

    [HttpGet("meta")]
    public async Task<IActionResult> GetMetaAsync(CancellationToken ct)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return NotFound();
        if (!_limiter.TryAcquire(User.GetUserId(), "meta", opts.MetaPermitLimitPerMinute))
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "rate_limited" });
        try
        {
            var meta = await _sidecar.GetMetaAsync(ct);
            var userId = User.GetUserId();
            var mySlot = await _slots.GetOrAssignSlotAsync(userId, (int)Math.Max(1, meta.NumSlots), ct);
            return Ok(new
            {
                meta.Mode,
                meta.Packing,
                meta.NumSlots,
                meta.EntrySize,
                meta.RingDim,
                meta.ShardSizeBytes,
                meta.NumShards,
                meta.SnapshotEpoch,
                meta.WSeedHex,
                MySlotIndex = mySlot,
            });
        }
        catch (PirSlotExhaustedException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_slots_full" });
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_unavailable" });
        }
    }

    [EnableRateLimiting("pir-status-session-key")]
    [RequestSizeLimit(MaxSessionKeyBytes)]
    [HttpPut("session-key")]
    public async Task<IActionResult> PutSessionKeyAsync(CancellationToken ct)
    {
        if (!HasValidDeviceClaim()) return Unauthorized();
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return NotFound();
        if (!_limiter.TryAcquire(User.GetUserId(), "session-key-put", opts.SessionKeyPermitLimitPerMinute))
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "rate_limited" });
        using var ms = new MemoryStream();
        await Request.Body.CopyToAsync(ms, ct);
        var body = ms.ToArray();
        if (body.Length == 0)
            return BadRequest(new { error = "empty_session_key" });
        if (body.Length > MaxSessionKeyBytes)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = "session_key_too_large" });
        try
        {
            await _sidecar.RegisterSessionKeyAsync(GetSessionKeyId(), body, ct);
            return NoContent();
        }
        catch (ArgumentException)
        {
            return BadRequest(new { error = "invalid_session_key" });
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_unavailable" });
        }
    }

    [EnableRateLimiting("pir-status-session-key")]
    [HttpDelete("session-key")]
    public async Task<IActionResult> DeleteSessionKeyAsync(CancellationToken ct)
    {
        if (!HasValidDeviceClaim()) return Unauthorized();
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return NotFound();
        if (!_limiter.TryAcquire(User.GetUserId(), "session-key-delete", opts.SessionKeyPermitLimitPerMinute))
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "rate_limited" });
        try
        {
            await _sidecar.EvictSessionKeyAsync(GetSessionKeyId(), ct);
            return NoContent();
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_unavailable" });
        }
    }

    [EnableRateLimiting("pir-status-write")]
    [RequestSizeLimit(SlotBytes)]
    [HttpPut("slot")]
    public async Task<IActionResult> PutSlotAsync(CancellationToken ct)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return NotFound();
        if (!_limiter.TryAcquire(User.GetUserId(), "slot-put", opts.WritePermitLimitPerMinute))
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "rate_limited" });
        using var ms = new MemoryStream();
        await Request.Body.CopyToAsync(ms, ct);
        var body = ms.ToArray();
        if (body.Length != SlotBytes)
            return BadRequest(new { error = "invalid_slot_length", expected = SlotBytes });
        try
        {
            var meta = await _sidecar.GetMetaAsync(ct);
            var userId = User.GetUserId();
            var capacity = (int)Math.Max(1, meta.NumSlots);
            for (var attempt = 0; attempt < 3; attempt++)
            {
                var slotIdx = await _slots.GetOrAssignSlotAsync(userId, capacity, ct);
                if (!await _slots.IsCurrentSlotAsync(userId, slotIdx, ct)) continue;
                await _sidecar.PutSlotAsync(slotIdx, body, ct);
                return NoContent();
            }
            return Conflict(new { error = "status_slot_changed" });
        }
        catch (PirSlotExhaustedException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_slots_full" });
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_unavailable" });
        }
    }

    [EnableRateLimiting("pir-status-write")]
    [HttpDelete("slot")]
    public async Task<IActionResult> DeleteSlotAsync(CancellationToken ct)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return NotFound();
        if (!_limiter.TryAcquire(User.GetUserId(), "slot-delete", opts.WritePermitLimitPerMinute))
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "rate_limited" });
        try
        {
            var meta = await _sidecar.GetMetaAsync(ct);
            var (prev, next) = await _slots.RotateSlotAsync(User.GetUserId(), (int)Math.Max(1, meta.NumSlots), ct);
            if (prev.HasValue)
                await _sidecar.DeleteSlotAsync(prev.Value, ct);
            return Ok(new { newSlotIndex = next });
        }
        catch (PirSlotExhaustedException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_slots_full" });
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_unavailable" });
        }
    }

    [EnableRateLimiting("pir-status-query")]
    [RequestSizeLimit(MaxQueryBodyBytes)]
    [HttpPost("query")]
    public async Task<IActionResult> QueryAsync(CancellationToken ct)
    {
        if (!HasValidDeviceClaim()) return Unauthorized();
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return NotFound();
        var userId = User.GetUserId();
        if (!_limiter.TryAcquire(userId, "query", opts.QueryPermitLimitPerMinute))
            return StatusCode(StatusCodes.Status429TooManyRequests, new { error = "rate_limited" });
        using var ms = new MemoryStream();
        await Request.Body.CopyToAsync(ms, ct);
        var body = ms.ToArray();
        if (body.Length == 0)
            return BadRequest(new { error = "empty_query" });
        if (body.Length > opts.MaxQueryBytes)
            return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = "query_too_large" });
        try
        {
            var resp = await _sidecar.QueryRegisteredAsync(GetSessionKeyId(), body, ct);
            return File(resp, "application/octet-stream");
        }
        catch (PirSessionKeyMissingException)
        {
            return NotFound(new { error = "session_key_required" });
        }
        catch (ArgumentException)
        {
            return BadRequest(new { error = "invalid_query" });
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_unavailable" });
        }
    }

    [HttpGet("board")]
    public async Task<IActionResult> GetBoardAsync(CancellationToken ct)
    {
        if (!_options.CurrentValue.Enabled) return NotFound();
        try
        {
            var board = await _sidecar.GetBoardAsync(ct);
            return File(board, "application/octet-stream");
        }
        catch (PirBoardDisabledException)
        {
            return Conflict(new { error = "board_disabled_use_pir" });
        }
        catch (PirSidecarUnavailableException)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new { error = "status_unavailable" });
        }
    }
}
