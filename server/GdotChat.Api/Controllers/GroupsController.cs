using GdotChat.Api.Security;
using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

[Authorize(Policy = ScopePolicies.Groups)]
[ApiController]
[Route("v1/groups")]
public class GroupsController : ControllerBase
{
    private readonly IGroupService _groups;
    private readonly ISealedSenderService _sealedSender;

    public GroupsController(IGroupService groups, ISealedSenderService sealedSender)
    {
        _groups = groups;
        _sealedSender = sealedSender;
    }

    [EnableRateLimiting("groups-create")]
    [RequireActiveDevice]
    [HttpPost]
    public async Task<ActionResult<GroupSummaryDto>> CreateAsync(
        [FromBody] CreateGroupRequest request,
        CancellationToken ct)
    {
        var result = await _groups.CreateAsync(User.GetUserId(), User.GetDeviceId(), request, ct);
        return Created($"/v1/groups/{result.Id}", result);
    }

    [HttpGet]
    public async Task<ActionResult<GroupListPageDto>> ListMineAsync(
        [FromQuery] int? limit,
        [FromQuery] string? after,
        CancellationToken ct) =>
        Ok(await _groups.ListMyGroupsAsync(User.GetUserId(), limit, after, ct));

    [EnableRateLimiting("group-read")]
    [HttpGet("{groupId:guid}/members")]
    public async Task<ActionResult<IReadOnlyList<GroupMemberDto>>> ListMembersAsync(
        Guid groupId,
        CancellationToken ct) =>
        Ok(await _groups.ListMembersAsync(User.GetUserId(), groupId, ct));

    [EnableRateLimiting("groups-mutate")]
    [RequireActiveDevice]
    [HttpPost("{groupId:guid}/members")]
    public async Task<IActionResult> AddMembersAsync(
        Guid groupId,
        [FromBody] AddGroupMembersRequest request,
        CancellationToken ct)
    {
        await _groups.AddMembersAsync(User.GetUserId(), User.GetDeviceId(), groupId, request, ct);
        return NoContent();
    }

    [EnableRateLimiting("groups-mutate")]
    [RequireActiveDevice]
    [HttpPost("{groupId:guid}/members/remove")]
    public async Task<IActionResult> RemoveMemberAsync(
        Guid groupId,
        [FromBody] RemoveGroupMemberRequest request,
        CancellationToken ct)
    {
        await _groups.RemoveMemberAsync(
            User.GetUserId(), User.GetDeviceId(), groupId, request.UserId, request.SignedMembershipBase64, ct);
        return NoContent();
    }

    [EnableRateLimiting("groups-mutate")]
    [RequireActiveDevice]
    [HttpPost("{groupId:guid}/leave")]
    public async Task<IActionResult> LeaveAsync(
        Guid groupId,
        [FromBody] LeaveGroupRequest request,
        CancellationToken ct)
    {
        await _groups.LeaveAsync(User.GetUserId(), User.GetDeviceId(), groupId, request.SignedMembershipBase64, ct);
        return NoContent();
    }

    [EnableRateLimiting("group-read")]
    [HttpGet("{groupId:guid}/membership")]
    public async Task<ActionResult<IReadOnlyList<GroupMembershipOpDto>>> ListOpsAsync(
        Guid groupId,
        [FromQuery] int afterEpoch = 0,
        [FromQuery] int? limit = null,
        CancellationToken ct = default)
    {
        var page = await _groups.ListOpsPageAsync(User.GetUserId(), groupId, afterEpoch, limit, ct);
        Response.Headers["X-Has-More"] = page.HasMore ? "true" : "false";
        if (page.NextAfterEpoch is int next)
            Response.Headers["X-Next-After-Epoch"] = next.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return Ok(page.Items);
    }

    [EnableRateLimiting("groups-mutate")]
    [RequireActiveDevice]
    [HttpPost("{groupId:guid}/membership")]
    public async Task<IActionResult> ConfirmAsync(
        Guid groupId,
        [FromBody] ConfirmGroupMembershipRequest request,
        CancellationToken ct)
    {
        await _groups.ConfirmLegacyAsync(
            User.GetUserId(), User.GetDeviceId(), groupId, request.SignedMembershipBase64, ct);
        return NoContent();
    }

    [EnableRateLimiting("groups-send")]
    [RequireActiveDevice]
    [HttpPost("{groupId:guid}/messages")]
    public async Task<ActionResult<SendGroupMessageResponse>> SendAsync(
        Guid groupId,
        [FromBody] SendGroupMessageRequest request,
        CancellationToken ct)
    {
        var result = await _groups.SendAsync(
            User.GetUserId(), User.GetDeviceId(), groupId, request, ct);
        return Created(string.Empty, result);
    }

    /// <summary>Round 6: set or rotate the group's sealed-delivery access key hash.</summary>
    [EnableRateLimiting("groups-mutate")]
    [RequireActiveDevice]
    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.Enforced, GroupMembership = BoundaryCheck.MissingKnownFinding, GuardTest = "Sec76_NonAdminMember_CannotUpdateGroupDeliveryAccess", Reason = "Open finding: SEC-76 (allows non-admin member to mutate delivery access key)")]
    [HttpPut("{groupId:guid}/delivery-access")]
    public async Task<IActionResult> UpdateDeliveryAccessAsync(
        Guid groupId,
        [FromBody] UpdateGroupDeliveryAccessRequest request,
        CancellationToken ct)
    {
        await _sealedSender.UpdateGroupDeliveryAccessAsync(User.GetUserId(), groupId, request, ct);
        return NoContent();
    }
}
