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

    /// <summary>Round 6: sealed-sender certificate issuance per device per hour.</summary>
    public int SealedCertPermitLimit { get; set; } = 20;
    public int SealedCertWindowSeconds { get; set; } = 3600;

    /// <summary>Round 6: anonymous sealed 1:1 send per IP per minute.</summary>
    public int SealedSendIpPermitLimit { get; set; } = 120;
    public int SealedSendIpWindowSeconds { get; set; } = 60;

    /// <summary>Round 6: anonymous sealed 1:1 send per recipient device per minute (in-memory).</summary>
    public int SealedSendRecipientPermitLimit { get; set; } = 60;
    public int SealedSendRecipientWindowSeconds { get; set; } = 60;

    /// <summary>Round 6: anonymous sealed group send per IP per minute.</summary>
    public int SealedGroupSendIpPermitLimit { get; set; } = 60;
    public int SealedGroupSendIpWindowSeconds { get; set; } = 60;

    /// <summary>Round 6: authenticated anonymous attachment upload token issuance per device per hour.</summary>
    public int SealedUploadTokenPermitLimit { get; set; } = 60;
    public int SealedUploadTokenWindowSeconds { get; set; } = 3600;

    /// <summary>Round 6: anonymous attachment upload requests per IP per minute.</summary>
    public int SealedAttachmentIpPermitLimit { get; set; } = 120;
    public int SealedAttachmentIpWindowSeconds { get; set; } = 60;

    /// <summary>SEC-01: per-device rate limits for /v1/federation/* proxy endpoints.</summary>
    public int FederationLookupPermitLimit { get; set; } = 30;
    public int FederationLookupWindowSeconds { get; set; } = 60;
    public int FederationSendPermitLimit { get; set; } = 60;
    public int FederationSendWindowSeconds { get; set; } = 60;
    /// <summary>PERF-10 Option 2: clients fetch federated attachments one chunk (~4 MiB) per request, so this is sized like Attachments:ChunkPermitLimit (180/min) instead of the old per-file budget of 20/min.</summary>
    public int FederationMediaPermitLimit { get; set; } = 180;
    public int FederationMediaWindowSeconds { get; set; } = 60;

    /// <summary>SEC-12: anonymous Key Transparency public read endpoints per IP.</summary>
    public int KtPublicPermitLimit { get; set; } = 60;
    public int KtPublicWindowSeconds { get; set; } = 60;

    /// <summary>SEC-12: anonymous Key Transparency witness cosignature submissions per IP.</summary>
    public int KtWitnessPermitLimit { get; set; } = 30;
    public int KtWitnessWindowSeconds { get; set; } = 60;

    /// <summary>SEC-12: anonymous APK update manifest reads per IP.</summary>
    public int UpdatesManifestPermitLimit { get; set; } = 30;
    public int UpdatesManifestWindowSeconds { get; set; } = 60;

    /// <summary>SEC-12: anonymous APK binary downloads per IP.</summary>
    public int UpdatesApkPermitLimit { get; set; } = 10;
    public int UpdatesApkWindowSeconds { get; set; } = 60;

    /// <summary>SEC-08: push token registration/clear per device.</summary>
    public int PushTokenPermitLimit { get; set; } = 20;
    public int PushTokenWindowSeconds { get; set; } = 60;

    /// <summary>SEC-08: outbound FCM/APNs push reachability probes per device.</summary>
    public int PushProbePermitLimit { get; set; } = 5;
    public int PushProbeWindowSeconds { get; set; } = 60;

    /// <summary>SEC-22: GDPR account data export per user.</summary>
    public int AccountExportPermitLimit { get; set; } = 10;
    public int AccountExportWindowSeconds { get; set; } = 3600;

    /// <summary>SEC-22: permanent account deletion attempts per user.</summary>
    public int AccountDeletePermitLimit { get; set; } = 5;
    public int AccountDeleteWindowSeconds { get; set; } = 3600;

    /// <summary>SEC-26: pre-key batch uploads per device.</summary>
    public int PreKeyUploadPermitLimit { get; set; } = 20;
    public int PreKeyUploadWindowSeconds { get; set; } = 3600;

    /// <summary>
    /// SEC-42 / SEC-48: global safety-net rate limit applied across endpoints (exempts /health,
    /// /ready, /metrics and /v1/s2s/*). Sized far above peak legitimate client traffic.
    /// Partitioned per device (or user if no device_id) when authenticated, else per hashed IP.
    /// </summary>
    public int GlobalPermitLimit { get; set; } = 2000;
    public int GlobalWindowSeconds { get; set; } = 60;

    /// <summary>SEC-42: message acks per device (client acks envelopes individually, not batched).</summary>
    public int MessageAckPermitLimit { get; set; } = 600;
    public int MessageAckWindowSeconds { get; set; } = 60;

    /// <summary>SEC-48: pending message inbox fetches per device (steady poll is 30 s + reconnect bursts).</summary>
    public int MessagesPendingPermitLimit { get; set; } = 120;
    public int MessagesPendingWindowSeconds { get; set; } = 60;

    /// <summary>SEC-42/SEC-48: attachment lifecycle (status, complete, download-complete, delete) per device.</summary>
    public int AttachmentLifecyclePermitLimit { get; set; } = 240;
    public int AttachmentLifecycleWindowSeconds { get; set; } = 60;

    /// <summary>SEC-42: history-blob lifecycle (complete, download-complete, delete) per device.</summary>
    public int HistoryBlobLifecyclePermitLimit { get; set; } = 600;
    public int HistoryBlobLifecycleWindowSeconds { get; set; } = 60;

    /// <summary>SEC-42: device-link approve / cosign-draft / cosign per user (expensive sig checks + device-list writes).</summary>
    public int LinkSessionApprovePermitLimit { get; set; } = 15;
    public int LinkSessionApproveWindowSeconds { get; set; } = 3600;

    /// <summary>SEC-48: device-link status and cosign-requests reads per device.</summary>
    public int LinkSessionReadPermitLimit { get; set; } = 60;
    public int LinkSessionReadWindowSeconds { get; set; } = 60;

    /// <summary>SEC-42: authenticated session endpoints (logout, notify-token) per device.</summary>
    public int AuthSessionPermitLimit { get; set; } = 20;
    public int AuthSessionWindowSeconds { get; set; } = 60;

    /// <summary>SEC-42: sealed-sender delivery-access updates per device.</summary>
    public int DeliveryAccessUpdatePermitLimit { get; set; } = 30;
    public int DeliveryAccessUpdateWindowSeconds { get; set; } = 3600;

    /// <summary>SEC-48: group member list and membership op log reads per device.</summary>
    public int GroupReadPermitLimit { get; set; } = 120;
    public int GroupReadWindowSeconds { get; set; } = 60;

    /// <summary>SEC-48: account device-list reads per device.</summary>
    public int AccountReadPermitLimit { get; set; } = 120;
    public int AccountReadWindowSeconds { get; set; } = 60;

    /// <summary>SEC-48: authenticated Key Transparency reads (head, checkpoint, inclusion, consistency) per device.</summary>
    public int KtReadPermitLimit { get; set; } = 120;
    public int KtReadWindowSeconds { get; set; } = 60;

    /// <summary>SEC-48: user profile and sealed-sender capability reads per device.</summary>
    public int ProfileReadPermitLimit { get; set; } = 120;
    public int ProfileReadWindowSeconds { get; set; } = 60;

    /// <summary>SEC-33: per-deviceId budget for unauthenticated login challenge requests.</summary>
    public int LoginChallengePermitLimit { get; set; } = 30;
    public int LoginChallengeWindowSeconds { get; set; } = 900;

    /// <summary>
    /// SEC-33: hard upper bound on live partition entries inside each bounded in-memory limiter
    /// (minimum clamp: 1). Process-local per instance; Redis-backed limiting is future work.
    /// </summary>
    public int LimiterMaxPartitions { get; set; } = 10_000;

    /// <summary>
    /// SEC-33: idle partition eviction timeout in seconds (0 = match each limiter window).
    /// </summary>
    public int LimiterIdleTimeoutSeconds { get; set; } = 0;
}
