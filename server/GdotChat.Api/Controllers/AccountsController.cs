using GdotChat.Api.Security;
using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Phase 1 MIK accounts and signed device lists.
/// Submissions are unauthenticated on purpose: the MIK / device-key signatures are the authentication.
/// Authenticated self-service endpoints (SEC-22) require a full session token.
/// </summary>
[ApiController]
[Route("v1/accounts")]
public class AccountsController : ControllerBase
{
    private readonly IDeviceListService _lists;
    private readonly IAccountLifecycleService _lifecycle;
    private readonly ILogger<AccountsController> _logger;

    public AccountsController(
        IDeviceListService lists,
        IAccountLifecycleService lifecycle,
        ILogger<AccountsController> logger)
    {
        _lists = lists;
        _lifecycle = lifecycle;
        _logger = logger;
    }

    [AllowAnonymous]
    [EnableRateLimiting("auth-register")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, SignatureVerification = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous account registration verified by MIK-signed device list v1.")]
    [HttpPost]
    public async Task<ActionResult<CreateAccountResult>> CreateAsync([FromBody] CreateAccountRequest request, CancellationToken ct)
    {
        var result = await _lists.CreateAccountAsync(request, ct);
        return Created(string.Empty, result);
    }

    /// <summary>Rate-limited pre-check so the app can reject a taken name before showing the 24 words.</summary>
    [AllowAnonymous]
    [EnableRateLimiting("username-check")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Public rate-limited username availability check.")]
    [HttpGet("username-available")]
    public async Task<ActionResult<UsernameAvailabilityDto>> UsernameAvailableAsync([FromQuery] string? username, CancellationToken ct) =>
        Ok(await _lists.UsernameAvailableAsync(username, ct));

    /// <summary>Step 10: account recovery on a new phone starts here (MIK public key from the 24 words).</summary>
    [AllowAnonymous]
    [EnableRateLimiting("auth-login")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous recovery lookup by MIK public key.")]
    [HttpGet("recovery")]
    public async Task<ActionResult<RecoveryLookupDto>> RecoveryLookupAsync([FromQuery] string? mik, CancellationToken ct) =>
        Ok(await _lists.LookupByMikAsync(mik, ct));

    /// <summary>SEC-22 / SEC-24 / PERF-19: streamed JSON export of all server-side data for the authenticated active device.</summary>
    [Authorize]
    [RequireActiveDevice]
    [EnableRateLimiting("account-export")]
    [ProducesResponseType(typeof(AccountExportDto), StatusCodes.Status200OK)]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "ExportMe_RequiresFullSessionAuth")]
    [HttpGet("me/export")]
    public async Task ExportMeAsync(CancellationToken ct)
    {
        var exportStarted = false;
        try
        {
            await _lifecycle.StreamMyDataExportAsync(
                User.GetUserId(),
                Response.Body,
                onBeforeWrite: () =>
                {
                    exportStarted = true;
                    Response.StatusCode = StatusCodes.Status200OK;
                    Response.ContentType = "application/json; charset=utf-8";
                    Response.Headers.CacheControl = "no-store";
                    Response.Headers.ContentDisposition = "attachment; filename=\"gdot-account-export.json\"";
                },
                ct);
        }
        catch (Exception ex) when (Response.HasStarted)
        {
            if (ex is OperationCanceledException && ct.IsCancellationRequested)
            {
                _logger.LogInformation("Account export stream cancelled by client for user {UserId}", User.GetUserId());
            }
            else
            {
                _logger.LogError(ex, "Account export stream failed after response started for user {UserId}", User.GetUserId());
            }
            // Abort the connection so the client sees a broken/truncated response and never a
            // valid-looking error object appended to partial JSON.
            HttpContext.Abort();
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            _logger.LogInformation("Account export cancelled by client before response started for user {UserId}", User.GetUserId());
            HttpContext.Abort();
        }
        catch when (exportStarted && !Response.HasStarted)
        {
            Response.Headers.Remove("Cache-Control");
            Response.Headers.Remove("Content-Disposition");
            Response.ContentType = null;
            throw;
        }
    }

    /// <summary>SEC-22 / SEC-24: permanently delete the authenticated user's account (active device + username confirmation + fresh device-key challenge signature).</summary>
    [Authorize]
    [RequireActiveDevice]
    [EnableRateLimiting("account-delete")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, SignatureVerification = BoundaryCheck.Enforced, GuardTest = "DeleteMe_RequiresFullSessionAuth")]
    [HttpDelete("me")]
    public async Task<ActionResult<DeleteAccountResponse>> DeleteMeAsync(
        [FromBody] DeleteAccountRequest? request,
        CancellationToken ct)
    {
        var result = await _lifecycle.DeleteMyAccountAsync(User.GetUserId(), User.GetDeviceId(), request, ct);
        return Ok(result);
    }

    [AllowAnonymous]
    [EnableRateLimiting("auth-login")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, SignatureVerification = BoundaryCheck.Enforced, CountCaps = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Anonymous device-list chain update verified by MIK/DSK signatures.")]
    [HttpPost("{userId:guid}/device-lists")]
    public async Task<ActionResult<SubmitDeviceListResult>> SubmitAsync(
        Guid userId,
        [FromBody] SubmitDeviceListRequest request,
        CancellationToken ct) =>
        Ok(await _lists.SubmitAsync(userId, request, ct));

    [Authorize(Policy = ScopePolicies.Users)]
    [EnableRateLimiting("account-read")]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts")]
    [HttpGet("{userId:guid}/device-lists")]
    public async Task<ActionResult<IReadOnlyList<StoredDeviceListDto>>> GetAsync(
        Guid userId,
        [FromQuery] long fromVersion = 1,
        [FromQuery] int limit = 100,
        CancellationToken ct = default) =>
        Ok(await _lists.GetListsAsync(userId, fromVersion, limit, ct));
}
