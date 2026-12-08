using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;

namespace GdotChat.Api.Authorization;

/// <summary>
/// Decision 2026-12-06 (1) / plan step 6 `RequireActiveDevice`: a PENDING device that has not
/// activated yet may log in, refresh, upload prekeys and read its own state, but it cannot send
/// messages, fetch other users' devices or prekey bundles, start session resets or attachments,
/// or create / post to groups. The claim is derived from the database on every request
/// (Program.cs OnTokenValidated), so activation takes effect immediately.
/// </summary>
[AttributeUsage(AttributeTargets.Class | AttributeTargets.Method)]
public sealed class RequireActiveDeviceAttribute : ActionFilterAttribute
{
    public const string PendingClaim = "gdot_device_pending";

    public override void OnActionExecuting(ActionExecutingContext context)
    {
        if (context.HttpContext.User.HasClaim(PendingClaim, "1"))
        {
            context.Result = new ObjectResult(new { error = "DEVICE_PENDING: this device is pending until it is activated" })
            {
                StatusCode = StatusCodes.Status403Forbidden,
            };
        }
    }
}
