using System.Globalization;
using GdotChat.Domain.Exceptions;

namespace GdotChat.Api.Middleware;

public class ExceptionHandlingMiddleware
{
    private readonly RequestDelegate _next;
    private readonly ILogger<ExceptionHandlingMiddleware> _logger;

    public ExceptionHandlingMiddleware(RequestDelegate next, ILogger<ExceptionHandlingMiddleware> logger)
    {
        _next = next;
        _logger = logger;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        try
        {
            await _next(context);
        }
        catch (Exception ex)
        {
            var (status, message) = MapException(ex);
            if (context.Response.HasStarted)
            {
                if (status >= 500)
                    _logger.LogError(ex, "Unhandled error after response started; aborting connection");
                else
                    _logger.LogWarning(ex, "Request failed after response started; aborting connection: {Message}", message);

                // SEC-39: never set StatusCode/headers or append JSON to an already-started stream.
                context.Abort();
                return;
            }

            if (status >= 500)
                _logger.LogError(ex, "Unhandled error");
            else
                _logger.LogWarning("Request failed: {Message}", message);

            if (status == StatusCodes.Status429TooManyRequests && ex is IRateLimitedException { RetryAfter: { } retryAfter })
            {
                var retryAfterSeconds = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds));
                context.Response.Headers.RetryAfter = retryAfterSeconds.ToString(CultureInfo.InvariantCulture);
            }
            context.Response.StatusCode = status;
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsJsonAsync(new { error = message });
        }
    }

    private static (int Status, string Message) MapException(Exception ex) => ex switch
    {
        UsernameTakenException => (409, ex.Message),
        DevicePendingException => (403, ex.Message),
        InvalidDeviceListException => (400, ex.Message),
        DeviceListForbiddenException => (403, ex.Message),
        DeviceListConflictException => (409, ex.Message),
        LinkSessionNotFoundException => (404, ex.Message),
        LinkSessionGoneException => (410, ex.Message),
        KtNotFoundException => (404, ex.Message),
        PreKeysExhaustedException => (428, ex.Message),
        ForbiddenDeviceException => (403, ex.Message),
        DeviceNotFoundException => (404, ex.Message),
        UserNotFoundException => (404, ex.Message),
        GroupNotFoundException => (404, ex.Message),
        NotGroupMemberException => (403, ex.Message),
        GroupAdminRequiredException => (403, ex.Message),
        GroupForbiddenException => (403, ex.Message),
        GroupSyncConflictException => (409, ex.Message),
        GroupFullException => (409, ex.Message),
        EnvelopeNotFoundException => (404, ex.Message),
        AttachmentNotFoundException => (404, ex.Message),
        AttachmentConflictException => (409, ex.Message),
        AttachmentTooLargeException => (413, ex.Message),
        InvalidAttachmentRequestException => (400, ex.Message),
        InvalidMessageRequestException => (400, ex.Message),
        InvalidSignedPreKeySignatureException => (400, ex.Message),
        InvalidPreKeyUploadException => (400, ex.Message),
        BadHttpRequestException badHttp when badHttp.StatusCode == StatusCodes.Status413PayloadTooLarge =>
            (413, "Request body exceeds the maximum allowed size"),
        SessionResetRateLimitedException => (429, ex.Message),
        DeviceLinkRateLimitedException => (429, ex.Message),
        WeakPasswordException => (400, ex.Message),
        RefreshTokenReuseException => (401, ex.Message),
        InvalidCredentialsException => (401, ex.Message),
        SealedAccessDeniedException => (401, ex.Message),
        InvalidUploadTokenException => (401, ex.Message),
        SealedRateLimitedException => (429, ex.Message),
        RecipientInboxFullException => (StatusCodes.Status507InsufficientStorage, RecipientInboxFullException.DefaultCode),
        UnauthorizedAccessException => (401, ex.Message),
        _ => (500, "An unexpected error occurred"),
    };
}
