namespace GdotChat.Application.Options;

public class RateLimitOptions
{
    public const string SectionName = "RateLimits";

    public int AuthRegisterPermitLimit { get; set; } = 5;
    public int AuthRegisterWindowSeconds { get; set; } = 3600;
    public int AuthLoginPermitLimit { get; set; } = 20;
    public int AuthLoginWindowSeconds { get; set; } = 3600;
    public int AuthRefreshPermitLimit { get; set; } = 30;
    public int AuthRefreshWindowSeconds { get; set; } = 60;

    public int PreKeyFetchCallerPermitLimit { get; set; } = 30;
    public int PreKeyFetchCallerWindowSeconds { get; set; } = 60;
    public int PreKeyFetchTargetPermitLimit { get; set; } = 60;
    public int PreKeyFetchTargetWindowSeconds { get; set; } = 60;

    public int MessagesSendPermitLimit { get; set; } = 60;
    public int UsersSearchPermitLimit { get; set; } = 30;
    public int GroupsCreatePermitLimit { get; set; } = 20;
    public int GroupsMutatePermitLimit { get; set; } = 60;
    public int GroupsSendPermitLimit { get; set; } = 60;

    /// <summary>Max session-reset signals from one device to one peer device per window.</summary>
    public int SessionResetPermitLimit { get; set; } = 5;
    public int SessionResetWindowSeconds { get; set; } = 3600;

    /// <summary>Step 8: new link sessions per IP (anonymous; each holds a full prekey bundle).</summary>
    public int LinkCreatePermitLimit { get; set; } = 10;
    public int LinkCreateWindowSeconds { get; set; } = 3600;
    /// <summary>Step 8: result polls per IP (the new device polls every ~2 s for up to 5 min).</summary>
    public int LinkPollPermitLimit { get; set; } = 120;
    public int LinkPollWindowSeconds { get; set; } = 60;

    /// <summary>Anonymous username pre-check (registration), per IP.</summary>
    public int UsernameCheckPermitLimit { get; set; } = 30;
    public int UsernameCheckWindowSeconds { get; set; } = 60;
}
