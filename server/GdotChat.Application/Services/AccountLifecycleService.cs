using System.Data;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

/// <summary>
/// SEC-22: server-side GDPR data export and permanent account deletion.
///
/// Deletion tombstones the <see cref="User"/> row (scrubbing all identity keys while keeping
/// <see cref="User.Id"/> and <see cref="User.Username"/>) because:
///  1. PostgreSQL enforces append-only triggers on <c>device_lists</c> and all Key Transparency
///     Merkle-tree tables (<c>kt_leaves</c>, <c>kt_tree_nodes</c>, <c>kt_tree_heads</c>,
///     <c>kt_witness_cosignatures</c>), which must never be mutated or deleted.
///  2. Existing <c>chat_groups.CreatedByUserId</c> and incoming <c>attachments.RecipientUserId</c>
///     foreign keys remain valid for other users.
///  3. Reserving the username prevents immediate re-registration/impersonation.
/// All devices, prekeys, refresh tokens, auth challenges, link sessions, pending envelopes
/// addressed to the user, group memberships, history blobs (DB + object storage), and owned
/// attachments (DB + object storage) are permanently deleted, outgoing undelivered envelopes
/// have <c>SenderDeviceId</c> nulled to preserve recipient delivery while breaking the FK, and
/// every live SignalR connection for the user's devices is disconnected.
/// </summary>
public class AccountLifecycleService : IAccountLifecycleService
{
    public const int ExportSchemaVersion = 2;

    private const int ExportFlushRowInterval = 64;
    private const int ExportFlushByteThreshold = 32 * 1024;

    public const string ExportE2eeNotice =
        "GDOT Chat uses end-to-end encryption. Message contents, contact lists, and chat histories "
        + "are encrypted on your devices and are not stored in plaintext on this server, so this "
        + "export contains only server-side account metadata. Append-only signed device list history "
        + "and Key Transparency Merkle-tree log records are retained to preserve cryptographic "
        + "integrity for all users.";

    private readonly DbContext _db;
    private readonly IPendingObjectDeletionProcessor _pendingDeletions;
    private readonly IDeviceConnectionTerminator _connections;
    private readonly IdentityOptions _identity;
    private readonly IdentityClock _clock;
    private readonly IOptionsMonitor<FederationOptions>? _federation;
    private readonly ILogger<AccountLifecycleService> _logger;
    private readonly IPirSlotRegistry? _pirSlots;
    private readonly IPirSidecarClient? _pirSidecar;

    public AccountLifecycleService(
        DbContext db,
        IPendingObjectDeletionProcessor pendingDeletions,
        IDeviceConnectionTerminator connections,
        IOptions<IdentityOptions> identityOptions,
        IdentityClock clock,
        ILogger<AccountLifecycleService> logger,
        IOptionsMonitor<FederationOptions>? federationOptions = null,
        IPirSlotRegistry? pirSlots = null,
        IPirSidecarClient? pirSidecar = null)
    {
        _db = db;
        _pendingDeletions = pendingDeletions;
        _connections = connections;
        _identity = identityOptions.Value;
        _clock = clock;
        _logger = logger;
        _federation = federationOptions;
        _pirSlots = pirSlots;
        _pirSidecar = pirSidecar;
    }

    public async Task StreamMyDataExportAsync(
        Guid userId,
        Stream output,
        Action? onBeforeWrite = null,
        CancellationToken ct = default)
    {
        // PERF-19: single read-only REPEATABLE READ transaction gives every section one consistent
        // snapshot while streaming row-by-row with constant memory.
        await using var tx = await _db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, ct);
        await _db.Database.ExecuteSqlRawAsync("SET TRANSACTION READ ONLY", ct);

        // Preflight BEFORE invoking onBeforeWrite or emitting any byte so missing/deleted users
        // still receive a normal 404 JSON error response.
        var user = await _db.Set<User>()
            .AsNoTracking()
            .Where(u => u.Id == userId && !u.IsDeleted)
            .Select(u => new
            {
                u.Id,
                u.Username,
                u.CreatedAt,
                u.CurrentDeviceListVersion,
                HasMasterIdentityKey = u.MasterIdentityKey != null && u.MasterIdentityKey.Length > 0,
                HasUserSigningKey = u.UserSigningKey != null && u.UserSigningKey.Length > 0,
            })
            .FirstOrDefaultAsync(ct)
            ?? throw new UserNotFoundException();

        var exportedAtUtc = DateTimeOffset.UtcNow;

        onBeforeWrite?.Invoke();

        var writer = new Utf8JsonWriter(output, new JsonWriterOptions { Indented = false });
        var completedNormally = false;
        try
        {
            writer.WriteStartObject();
            writer.WriteNumber("schemaVersion", ExportSchemaVersion);
            writer.WriteString("exportedAtUtc", exportedAtUtc);
            writer.WriteString("e2eeNotice", ExportE2eeNotice);

            writer.WriteStartObject("account");
            writer.WriteString("userId", user.Id);
            writer.WriteString("username", user.Username);
            writer.WriteString("createdAtUtc", user.CreatedAt);
            writer.WriteNumber("currentDeviceListVersion", user.CurrentDeviceListVersion);
            writer.WriteBoolean("hasMasterIdentityKey", user.HasMasterIdentityKey);
            writer.WriteBoolean("hasUserSigningKey", user.HasUserSigningKey);
            writer.WriteEndObject();

            // Push header + account metadata immediately so clients receive first bytes quickly.
            await writer.FlushAsync(ct);

            // Devices (projected to exclude PushToken and DeliveryAccessKeyHash bytes).
            writer.WriteStartArray("devices");
            var rowsSinceFlush = 0;
            await foreach (var d in _db.Set<Device>()
                .AsNoTracking()
                .Where(d => d.UserId == userId)
                .OrderBy(d => d.CreatedAt)
                .Select(d => new
                {
                    d.Id,
                    d.Name,
                    d.RegistrationId,
                    d.IdentityKeyPublic,
                    d.DskPublic,
                    d.HardwareLevel,
                    d.State,
                    d.ActivatesAt,
                    d.AddedInVersion,
                    d.CreatedAt,
                    d.LastSeenAt,
                    d.SealedSenderSupported,
                    d.AllowUnidentifiedFromAnyone,
                    HasDeliveryAccessKey = d.DeliveryAccessKeyHash != null && d.DeliveryAccessKeyHash.Length > 0,
                    HasPushToken = d.PushToken != null && d.PushToken != "",
                    d.PushPlatform,
                    d.PushTokenUpdatedAt,
                    d.AppVersion,
                })
                .AsAsyncEnumerable()
                .WithCancellation(ct))
            {
                writer.WriteStartObject();
                writer.WriteString("deviceId", d.Id);
                writer.WriteString("name", d.Name);
                writer.WriteNumber("registrationId", d.RegistrationId);
                writer.WriteBase64String("identityKeyPublicBase64", d.IdentityKeyPublic);
                WriteNullableBase64(writer, "dskPublicBase64", d.DskPublic);
                WriteNullableString(writer, "hardwareLevel", d.HardwareLevel?.ToString());
                writer.WriteString("state", d.State.ToString());
                WriteNullableDateTimeOffset(writer, "activatesAtUtc", d.ActivatesAt);
                WriteNullableInt64(writer, "addedInVersion", d.AddedInVersion);
                writer.WriteString("createdAtUtc", d.CreatedAt);
                writer.WriteString("lastSeenAtUtc", d.LastSeenAt);
                writer.WriteBoolean("sealedSenderSupported", d.SealedSenderSupported);
                writer.WriteBoolean("allowUnidentifiedFromAnyone", d.AllowUnidentifiedFromAnyone);
                writer.WriteBoolean("hasDeliveryAccessKey", d.HasDeliveryAccessKey);
                writer.WriteBoolean("hasPushToken", d.HasPushToken);
                WriteNullableString(writer, "pushPlatform", d.PushPlatform);
                WriteNullableDateTimeOffset(writer, "pushTokenUpdatedAtUtc", d.PushTokenUpdatedAt);
                WriteNullableString(writer, "appVersion", d.AppVersion);
                writer.WriteEndObject();

                rowsSinceFlush = await FlushIfDueAsync(writer, rowsSinceFlush + 1, ct);
            }
            writer.WriteEndArray();
            await FlushIfPendingAsync(writer, ct);

            // Device lists (projected to exclude Body, SignedEnvelope, and PrevHash).
            writer.WriteStartArray("deviceLists");
            rowsSinceFlush = 0;
            await foreach (var l in _db.Set<StoredDeviceList>()
                .AsNoTracking()
                .Where(l => l.UserId == userId)
                .OrderBy(l => l.Version)
                .Select(l => new
                {
                    l.Version,
                    l.SignerKind,
                    l.IssuedAtMs,
                    l.CreatedAt,
                    l.ListHash,
                })
                .AsAsyncEnumerable()
                .WithCancellation(ct))
            {
                writer.WriteStartObject();
                writer.WriteNumber("version", l.Version);
                writer.WriteNumber("signerKind", l.SignerKind);
                writer.WriteNumber("issuedAtMs", l.IssuedAtMs);
                writer.WriteString("createdAtUtc", l.CreatedAt);
                writer.WriteBase64String("listHashBase64", l.ListHash);
                writer.WriteEndObject();

                rowsSinceFlush = await FlushIfDueAsync(writer, rowsSinceFlush + 1, ct);
            }
            writer.WriteEndArray();
            await FlushIfPendingAsync(writer, ct);

            // Group memberships.
            writer.WriteStartArray("groups");
            rowsSinceFlush = 0;
            await foreach (var m in _db.Set<GroupMember>()
                .AsNoTracking()
                .Where(m => m.UserId == userId)
                .OrderBy(m => m.JoinedAt)
                .Select(m => new
                {
                    m.GroupId,
                    m.Role,
                    m.JoinedAt,
                    m.LeftAt,
                })
                .AsAsyncEnumerable()
                .WithCancellation(ct))
            {
                writer.WriteStartObject();
                writer.WriteString("groupId", m.GroupId);
                writer.WriteString("role", m.Role.ToString().ToLowerInvariant());
                writer.WriteString("joinedAtUtc", m.JoinedAt);
                WriteNullableDateTimeOffset(writer, "leftAtUtc", m.LeftAt);
                writer.WriteEndObject();

                rowsSinceFlush = await FlushIfDueAsync(writer, rowsSinceFlush + 1, ct);
            }
            writer.WriteEndArray();

            // Pending envelopes count via SQL subquery (never materializes deviceIds).
            var pendingCount = await _db.Set<MessageEnvelope>()
                .AsNoTracking()
                .CountAsync(
                    e => _db.Set<Device>().Any(d => d.UserId == userId && d.Id == e.RecipientDeviceId),
                    ct);
            writer.WriteNumber("pendingEnvelopesCount", pendingCount);
            await FlushIfPendingAsync(writer, ct);

            // History blobs via SQL subquery.
            writer.WriteStartArray("historyBlobs");
            rowsSinceFlush = 0;
            await foreach (var b in _db.Set<HistoryBlob>()
                .AsNoTracking()
                .Where(b =>
                    b.UserId == userId
                    || _db.Set<Device>().Any(d =>
                        d.UserId == userId
                        && (d.Id == b.SenderDeviceId || d.Id == b.RecipientDeviceId)))
                .OrderBy(b => b.CreatedAt)
                .Select(b => new
                {
                    b.Id,
                    b.SenderDeviceId,
                    b.RecipientDeviceId,
                    b.SizeBytes,
                    b.ChunkCount,
                    b.Status,
                    b.CreatedAt,
                    b.ExpiresAt,
                    b.CompletedAt,
                })
                .AsAsyncEnumerable()
                .WithCancellation(ct))
            {
                writer.WriteStartObject();
                writer.WriteString("blobId", b.Id);
                writer.WriteString("senderDeviceId", b.SenderDeviceId);
                writer.WriteString("recipientDeviceId", b.RecipientDeviceId);
                writer.WriteNumber("sizeBytes", b.SizeBytes);
                writer.WriteNumber("chunkCount", b.ChunkCount);
                writer.WriteString("status", b.Status.ToString().ToLowerInvariant());
                writer.WriteString("createdAtUtc", b.CreatedAt);
                writer.WriteString("expiresAtUtc", b.ExpiresAt);
                WriteNullableDateTimeOffset(writer, "completedAtUtc", b.CompletedAt);
                writer.WriteEndObject();

                rowsSinceFlush = await FlushIfDueAsync(writer, rowsSinceFlush + 1, ct);
            }
            writer.WriteEndArray();
            await FlushIfPendingAsync(writer, ct);

            // Attachments via SQL subquery (projected to exclude UploadTokenHash).
            writer.WriteStartArray("attachments");
            rowsSinceFlush = 0;
            await foreach (var a in _db.Set<Attachment>()
                .AsNoTracking()
                .Where(a =>
                    a.SenderDeviceId != null
                    && _db.Set<Device>().Any(d => d.UserId == userId && d.Id == a.SenderDeviceId.Value))
                .OrderBy(a => a.CreatedAt)
                .Select(a => new
                {
                    a.Id,
                    a.SenderDeviceId,
                    a.RecipientUserId,
                    a.GroupId,
                    a.PlainSizeBytes,
                    a.ChunkCount,
                    a.Status,
                    a.CreatedAt,
                    a.ExpiresAt,
                    a.CompletedAt,
                    a.DownloadedAt,
                })
                .AsAsyncEnumerable()
                .WithCancellation(ct))
            {
                writer.WriteStartObject();
                writer.WriteString("attachmentId", a.Id);
                WriteNullableGuid(writer, "senderDeviceId", a.SenderDeviceId);
                WriteNullableGuid(writer, "recipientUserId", a.RecipientUserId);
                WriteNullableGuid(writer, "groupId", a.GroupId);
                writer.WriteNumber("plainSizeBytes", a.PlainSizeBytes);
                writer.WriteNumber("chunkCount", a.ChunkCount);
                writer.WriteString("status", a.Status.ToString().ToLowerInvariant());
                writer.WriteString("createdAtUtc", a.CreatedAt);
                writer.WriteString("expiresAtUtc", a.ExpiresAt);
                WriteNullableDateTimeOffset(writer, "completedAtUtc", a.CompletedAt);
                WriteNullableDateTimeOffset(writer, "downloadedAtUtc", a.DownloadedAt);
                writer.WriteEndObject();

                rowsSinceFlush = await FlushIfDueAsync(writer, rowsSinceFlush + 1, ct);
            }
            writer.WriteEndArray();

            // Completeness marker written strictly last so a stream truncated anywhere before
            // the end (even right between sections) can never validate as complete.
            writer.WriteBoolean("complete", true);
            writer.WriteEndObject();
            await writer.FlushAsync(ct);
            completedNormally = true;
        }
        finally
        {
            if (!completedNormally)
            {
                // Discard buffered partial state so DisposeAsync never attempts to flush a broken stream
                // or mask the original exception.
                try
                {
                    writer.Reset();
                }
                catch
                {
                    // Ignore reset failures on aborted writers.
                }
            }
            await writer.DisposeAsync();
        }

        await tx.CommitAsync(CancellationToken.None);
    }

    private static async Task<int> FlushIfDueAsync(Utf8JsonWriter writer, int rowsSinceFlush, CancellationToken ct)
    {
        if (rowsSinceFlush >= ExportFlushRowInterval || writer.BytesPending >= ExportFlushByteThreshold)
        {
            await writer.FlushAsync(ct);
            return 0;
        }
        return rowsSinceFlush;
    }

    private static async Task FlushIfPendingAsync(Utf8JsonWriter writer, CancellationToken ct)
    {
        if (writer.BytesPending > 0)
        {
            await writer.FlushAsync(ct);
        }
    }

    private static void WriteNullableString(Utf8JsonWriter writer, string propertyName, string? value)
    {
        if (value is null) writer.WriteNull(propertyName);
        else writer.WriteString(propertyName, value);
    }

    private static void WriteNullableGuid(Utf8JsonWriter writer, string propertyName, Guid? value)
    {
        if (value is null) writer.WriteNull(propertyName);
        else writer.WriteString(propertyName, value.Value);
    }

    private static void WriteNullableInt64(Utf8JsonWriter writer, string propertyName, long? value)
    {
        if (value is null) writer.WriteNull(propertyName);
        else writer.WriteNumber(propertyName, value.Value);
    }

    private static void WriteNullableDateTimeOffset(Utf8JsonWriter writer, string propertyName, DateTimeOffset? value)
    {
        if (value is null) writer.WriteNull(propertyName);
        else writer.WriteString(propertyName, value.Value);
    }

    private static void WriteNullableBase64(Utf8JsonWriter writer, string propertyName, byte[]? value)
    {
        if (value is null) writer.WriteNull(propertyName);
        else writer.WriteBase64String(propertyName, value);
    }

    public async Task<DeleteAccountResponse> DeleteMyAccountAsync(
        Guid userId,
        Guid deviceId,
        DeleteAccountRequest? request,
        CancellationToken ct = default)
    {
        var normalizedConfirm = (request?.ConfirmUsername ?? string.Empty).Trim().TrimStart('@');
        if (string.IsNullOrEmpty(normalizedConfirm))
            throw new InvalidMessageRequestException("CONFIRM_USERNAME_REQUIRED: confirmUsername is required to delete your account");

        if (request is null
            || request.ChallengeId == Guid.Empty
            || string.IsNullOrWhiteSpace(request.NonceBase64)
            || string.IsNullOrWhiteSpace(request.IdentitySignatureBase64)
            || string.IsNullOrWhiteSpace(request.DskSignatureBase64))
        {
            throw new InvalidMessageRequestException(
                "STEP_UP_REQUIRED: challengeId, nonceBase64, identitySignatureBase64, and dskSignatureBase64 are required");
        }

        byte[] nonce, idSig, dskSig;
        try
        {
            nonce = Convert.FromBase64String(request.NonceBase64);
            idSig = Convert.FromBase64String(request.IdentitySignatureBase64);
            dskSig = Convert.FromBase64String(request.DskSignatureBase64);
        }
        catch (FormatException)
        {
            throw new InvalidMessageRequestException("STEP_UP_MALFORMED: challenge nonce and signatures must be valid base64");
        }

        if (nonce.Length != AccountDeleteChallengeMessage.NonceLength)
            throw new InvalidMessageRequestException("STEP_UP_MALFORMED: challenge nonce must be 32 bytes");

        var now = DateTimeOffset.UtcNow;
        var identityNow = _clock.UtcNow;

        // Defense in depth alongside [RequireActiveDevice]: confirm the calling device belongs to
        // the authenticated user, is not deleted/inactive, and is not still in its pending window.
        var callingDevice = await _db.Set<Device>()
            .AsNoTracking()
            .Include(d => d.User)
            .FirstOrDefaultAsync(d => d.Id == deviceId && d.UserId == userId, ct);
        if (callingDevice is null || callingDevice.User.IsDeleted)
            throw new InvalidCredentialsException();
        if (callingDevice.State == DeviceState.Pending
            && !(callingDevice.ActivatesAt is { } activatesAt && activatesAt <= identityNow))
        {
            throw new DevicePendingException();
        }
        if (callingDevice.State is not (DeviceState.Active or DeviceState.Pending)
            || callingDevice.DskPublic is null
            || callingDevice.User.MasterIdentityKey is null)
        {
            throw new InvalidCredentialsException();
        }

        // Single use: atomically consume the challenge BEFORE opening the deletion transaction so
        // it is permanently burnt on the first attempt (right or wrong) and can never be replayed.
        var consumed = await _db.Database.ExecuteSqlAsync($"""
            UPDATE auth_challenges
            SET "ConsumedAt" = {now}
            WHERE "Id" = {request.ChallengeId}
              AND "DeviceId" = {deviceId}
              AND "ConsumedAt" IS NULL
              AND "ExpiresAt" > {now}
            """, ct);
        if (consumed != 1)
            throw new InvalidCredentialsException();

        var challenge = await _db.Set<AuthChallenge>()
            .AsNoTracking()
            .FirstAsync(c => c.Id == request.ChallengeId, ct);
        if (!CryptographicOperations.FixedTimeEquals(SHA256.HashData(nonce), challenge.NonceHash))
            throw new InvalidCredentialsException();

        var stepUpMessage = AccountDeleteChallengeMessage.Build(
            nonce,
            userId,
            deviceId,
            _identity.LoginOrigin,
            challenge.IssuedAt.ToUnixTimeMilliseconds());
        var idOk = XEdDsa.Verify(callingDevice.IdentityKeyPublic, stepUpMessage, idSig);
        var dskOk = P256Verify.Verify(callingDevice.DskPublic, stepUpMessage, dskSig);
        if (!(idOk & dskOk))
            throw new InvalidCredentialsException();

        Guid[] deviceIds;
        List<(Guid Id, int ChunkCount)> historyBlobsToDelete;
        List<(Guid Id, int ChunkCount)> attachmentsToDelete;
        int? pirSlotToWipe = null;
        List<Guid> enqueuedDeletionIds = [];

        await using (var tx = await _db.Database.BeginTransactionAsync(ct))
        {
            var user = await _db.Set<User>()
                .FromSql($"""SELECT * FROM users WHERE "Id" = {userId} FOR UPDATE""")
                .AsTracking()
                .FirstOrDefaultAsync(ct)
                ?? throw new UserNotFoundException();

            if (user.IsDeleted)
                throw new UserNotFoundException();

            var stillActive = await _db.Set<Device>()
                .AsNoTracking()
                .AnyAsync(d =>
                    d.Id == deviceId
                    && d.UserId == userId
                    && (d.State == DeviceState.Active
                        || (d.State == DeviceState.Pending && d.ActivatesAt != null && d.ActivatesAt <= identityNow)),
                    ct);
            if (!stillActive)
                throw new InvalidCredentialsException();

            if (!string.Equals(normalizedConfirm, user.Username, StringComparison.OrdinalIgnoreCase))
            {
                await tx.RollbackAsync(ct);
                throw new InvalidMessageRequestException(
                    "CONFIRM_USERNAME_MISMATCH: confirmation username does not match your account");
            }

            deviceIds = await _db.Set<Device>()
                .AsNoTracking()
                .Where(d => d.UserId == userId)
                .Select(d => d.Id)
                .ToArrayAsync(ct);

            historyBlobsToDelete = (await _db.Set<HistoryBlob>()
                .AsNoTracking()
                .Where(b =>
                    b.UserId == userId
                    || (deviceIds.Length > 0 && (deviceIds.Contains(b.SenderDeviceId) || deviceIds.Contains(b.RecipientDeviceId))))
                .Select(b => new { b.Id, b.ChunkCount })
                .ToListAsync(ct))
                .Select(b => (b.Id, b.ChunkCount))
                .ToList();

            attachmentsToDelete = deviceIds.Length == 0
                ? []
                : (await _db.Set<Attachment>()
                    .AsNoTracking()
                    .Where(a => a.SenderDeviceId != null && deviceIds.Contains(a.SenderDeviceId.Value))
                    .Select(a => new { a.Id, a.ChunkCount })
                    .ToListAsync(ct))
                    .Select(a => (a.Id, a.ChunkCount))
                    .ToList();

            var profilePhotosToDelete = await _db.Set<ProfilePhoto>()
                .AsNoTracking()
                .Where(p => p.UserId == userId || (deviceIds.Length > 0 && deviceIds.Contains(p.UploadedByDeviceId)))
                .Select(p => p.Id)
                .ToListAsync(ct);

            if (deviceIds.Length > 0)
            {
                // 1. Delete pending incoming envelopes addressed to this user's devices.
                await _db.Set<MessageEnvelope>()
                    .Where(e => deviceIds.Contains(e.RecipientDeviceId))
                    .ExecuteDeleteAsync(ct);

                // 2. Null out SenderDeviceId on undelivered outgoing envelopes so recipient delivery
                //    is preserved while breaking the RESTRICT FK to the deleted device.
                await _db.Set<MessageEnvelope>()
                    .Where(e => e.SenderDeviceId != null && deviceIds.Contains(e.SenderDeviceId.Value))
                    .ExecuteUpdateAsync(s => s.SetProperty(e => e.SenderDeviceId, (Guid?)null), ct);

                // 3. Delete refresh tokens, prekeys, and auth challenges for all user devices.
                await _db.Set<RefreshToken>()
                    .Where(t => deviceIds.Contains(t.DeviceId))
                    .ExecuteDeleteAsync(ct);
                await _db.Set<SignedPreKey>()
                    .Where(k => deviceIds.Contains(k.DeviceId))
                    .ExecuteDeleteAsync(ct);
                await _db.Set<OneTimePreKey>()
                    .Where(k => deviceIds.Contains(k.DeviceId))
                    .ExecuteDeleteAsync(ct);
                await _db.Set<KyberPreKey>()
                    .Where(k => deviceIds.Contains(k.DeviceId))
                    .ExecuteDeleteAsync(ct);
                await _db.Set<AuthChallenge>()
                    .Where(c => deviceIds.Contains(c.DeviceId))
                    .ExecuteDeleteAsync(ct);
            }

            // 4. Delete link sessions owned or co-signed/approved by this user or any of their devices.
            await _db.Set<LinkSession>()
                .Where(s =>
                    s.CosignUserId == userId
                    || s.ApprovedUserId == userId
                    || (deviceIds.Length > 0 && deviceIds.Contains(s.NewDeviceId))
                    || (deviceIds.Length > 0 && s.CosignFirstDeviceId != null && deviceIds.Contains(s.CosignFirstDeviceId.Value)))
                .ExecuteDeleteAsync(ct);

            // 5. Remove group memberships (ChatGroup and membership op chain stay intact for other members).
            await _db.Set<GroupMember>()
                .Where(m => m.UserId == userId)
                .ExecuteDeleteAsync(ct);

            // 5b. SEC-36: delete FederatedGroupRoute rows for this user in the same transaction
            //     and durably enqueue signed S2S route-retire notifications for participating peers.
            string? localDomain = null;
            var fedOpts = _federation?.CurrentValue;
            if (fedOpts is { Enabled: true } && FederationDomain.TryNormalize(fedOpts.ServerDomain, out var normalizedLocal))
                localDomain = normalizedLocal;

            var userRoutes = await _db.Set<FederatedGroupRoute>()
                .AsNoTracking()
                .Where(r => r.RemoteUserId == userId && (localDomain == null || r.RemoteServerDomain == localDomain))
                .Select(r => new { r.GroupId, r.HomeServerDomain, r.RemoteServerDomain })
                .ToListAsync(ct);

            if (userRoutes.Count > 0)
            {
                if (localDomain is not null)
                {
                    var groupIds = userRoutes.Select(r => r.GroupId).Distinct().ToArray();
                    var peerRoutes = await _db.Set<FederatedGroupRoute>()
                        .AsNoTracking()
                        .Where(r => groupIds.Contains(r.GroupId))
                        .Select(r => new { r.GroupId, r.HomeServerDomain, r.RemoteServerDomain })
                        .ToListAsync(ct);

                    var targets = new HashSet<(Guid GroupId, string PeerDomain)>();
                    foreach (var r in peerRoutes)
                    {
                        if (FederationDomain.TryNormalize(r.HomeServerDomain, out var home) && !string.Equals(home, localDomain, StringComparison.Ordinal))
                            targets.Add((r.GroupId, home));
                        if (FederationDomain.TryNormalize(r.RemoteServerDomain, out var peer) && !string.Equals(peer, localDomain, StringComparison.Ordinal))
                            targets.Add((r.GroupId, peer));
                    }

                    if (targets.Count > 0)
                    {
                        var outboxItems = targets
                            .Select(t =>
                            {
                                var hashBytes = SHA256.HashData(Encoding.UTF8.GetBytes($"{t.GroupId:N}:{userId:N}:{t.PeerDomain}"));
                                var suffix = Convert.ToHexString(hashBytes).ToLowerInvariant()[..16];
                                var idemKey = $"route-retire:{t.GroupId:N}:{userId:N}:{suffix}";
                                var payload = JsonSerializer.Serialize(new S2SGroupRouteRetireRequest(
                                    t.GroupId,
                                    userId,
                                    localDomain,
                                    now));
                                return new { t.GroupId, t.PeerDomain, IdemKey = idemKey, Payload = payload };
                            })
                            .ToList();

                        var candidateKeys = outboxItems.Select(x => x.IdemKey).ToArray();
                        var existingKeys = candidateKeys.Length == 0
                            ? new HashSet<string>(StringComparer.Ordinal)
                            : (await _db.Set<FederatedOutboxItem>()
                                .AsNoTracking()
                                .Where(o => candidateKeys.Contains(o.IdempotencyKey))
                                .Take(candidateKeys.Length)
                                .Select(o => o.IdempotencyKey)
                                .ToListAsync(ct))
                                .ToHashSet(StringComparer.Ordinal);

                        foreach (var item in outboxItems)
                        {
                            if (existingKeys.Contains(item.IdemKey))
                                continue;
                            _db.Set<FederatedOutboxItem>().Add(new FederatedOutboxItem
                            {
                                Id = Guid.NewGuid(),
                                IdempotencyKey = item.IdemKey,
                                TargetServerDomain = item.PeerDomain,
                                EndpointPath = $"/v1/s2s/groups/{item.GroupId:D}/routes/retire",
                                PayloadJson = item.Payload,
                                Status = "pending",
                                AttemptCount = 0,
                                CreatedAt = now,
                                NextAttemptAt = now,
                                ExpiresAt = now.AddDays(7),
                            });
                        }
                    }
                }

                await _db.Set<FederatedGroupRoute>()
                    .Where(r => r.RemoteUserId == userId && (localDomain == null || r.RemoteServerDomain == localDomain))
                    .ExecuteDeleteAsync(ct);
            }

            // 6. Delete history blob rows (including any referencing user's devices).
            if (historyBlobsToDelete.Count > 0)
            {
                var blobIds = historyBlobsToDelete.Select(b => b.Id).ToArray();
                await _db.Set<HistoryBlob>()
                    .Where(b => blobIds.Contains(b.Id))
                    .ExecuteDeleteAsync(ct);
            }

            // 7. Delete owned attachment rows (AttachmentDownloads cascade) and profile photos.
            if (attachmentsToDelete.Count > 0)
            {
                var attachmentIds = attachmentsToDelete.Select(a => a.Id).ToArray();
                await _db.Set<Attachment>()
                    .Where(a => attachmentIds.Contains(a.Id))
                    .ExecuteDeleteAsync(ct);
            }
            if (profilePhotosToDelete.Count > 0)
            {
                await _db.Set<ProfilePhoto>()
                    .Where(p => profilePhotosToDelete.Contains(p.Id))
                    .ExecuteDeleteAsync(ct);
            }

            // 7b. SEC-25: atomically enqueue object-storage deletions in the same transaction so
            //     transient RustFS/MinIO failures or process crashes never orphan encrypted objects.
            var objectsToQueue = new Dictionary<Guid, (int ChunkCount, string Reason)>();
            foreach (var (id, chunkCount) in historyBlobsToDelete)
            {
                if (id == Guid.Empty) continue;
                objectsToQueue[id] = objectsToQueue.TryGetValue(id, out var existing)
                    ? (Math.Max(existing.ChunkCount, chunkCount), existing.Reason)
                    : (chunkCount, "account_delete_history_blob");
            }
            foreach (var (id, chunkCount) in attachmentsToDelete)
            {
                if (id == Guid.Empty) continue;
                objectsToQueue[id] = objectsToQueue.TryGetValue(id, out var existing)
                    ? (Math.Max(existing.ChunkCount, chunkCount), existing.Reason)
                    : (chunkCount, "account_delete_attachment");
            }
            foreach (var id in profilePhotosToDelete)
            {
                if (id == Guid.Empty) continue;
                objectsToQueue[id] = (1, "account_delete_profile_photo");
            }
            if (objectsToQueue.Count > 0)
            {
                var candidateIds = objectsToQueue.Keys.ToArray();
                var alreadyQueued = await _db.Set<PendingObjectDeletion>()
                    .AsNoTracking()
                    .Where(p => candidateIds.Contains(p.ObjectId))
                    .Select(p => p.ObjectId)
                    .ToListAsync(ct);
                var existingSet = alreadyQueued.ToHashSet();

                foreach (var (objectId, (chunkCount, reason)) in objectsToQueue)
                {
                    if (existingSet.Contains(objectId))
                        continue;
                    var row = new PendingObjectDeletion
                    {
                        Id = Guid.NewGuid(),
                        ObjectId = objectId,
                        ChunkCount = chunkCount,
                        Reason = reason,
                        CreatedAt = now,
                        Attempts = 0,
                        NextRetryAt = now,
                        LastError = null,
                    };
                    _db.Set<PendingObjectDeletion>().Add(row);
                    enqueuedDeletionIds.Add(row.Id);
                }
            }

            // 7b. SEC-46: delete any pending anonymous (sealed-sender) upload tokens addressed to this user.
            await _db.Set<AnonymousUploadToken>()
                .Where(t => t.RecipientUserId == userId)
                .ExecuteDeleteAsync(ct);

            // 7c. PIR online status: drop the user's persisted slot assignment inside the same
            //     transaction. The user row is only tombstoned, so the FK cascade never fires.
            pirSlotToWipe = await _db.Set<PirSlotAssignment>()
                .AsNoTracking()
                .Where(a => a.UserId == userId)
                .Select(a => (int?)a.SlotIndex)
                .FirstOrDefaultAsync(ct);
            await _db.Set<PirSlotAssignment>()
                .Where(a => a.UserId == userId)
                .ExecuteDeleteAsync(ct);

            // 8. Delete devices (wipes push tokens, identity keys, DSKs, delivery access key hashes).
            if (deviceIds.Length > 0)
            {
                await _db.Set<Device>()
                    .Where(d => d.UserId == userId)
                    .ExecuteDeleteAsync(ct);
            }

            // 9. Scrub identity keys and tombstone user row (reserves Username, preserves append-only
            //    device_lists / KT Merkle tree and chat_groups.CreatedByUserId FK integrity).
            user.IsDeleted = true;
            user.DeletedAt = now;
            user.MasterIdentityKey = null;
            user.UserSigningKey = null;
            user.CurrentDeviceListVersion = 0;

            await _db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
        }

        // SEC-25: immediate best-effort drain of the outbox rows committed above. Any failure leaves
        // the row persisted with exponential backoff + LastError for PendingObjectDeletionWorker.
        if (enqueuedDeletionIds.Count > 0)
        {
            try
            {
                await _pendingDeletions.DrainIdsAsync(enqueuedDeletionIds, ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                _logger.LogWarning(
                    ex,
                    "SEC-25: immediate object deletion drain failed for user {UserId}; {Count} row(s) remain queued for retry",
                    userId,
                    enqueuedDeletionIds.Count);
            }
        }

        // PIR online status: free the slot in this process's registry (and any row re-created by a
        // concurrent request), wipe the slot ciphertext, and evict every cached session packing key
        // of the deleted user's devices. Best-effort: the DB row is already gone.
        int? freedSlot = null;
        if (_pirSlots is not null)
        {
            try
            {
                var registrySlot = await _pirSlots.RemoveUserAsync(userId, ct);
                freedSlot = registrySlot ?? pirSlotToWipe;
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                _logger.LogWarning(ex, "PIR slot registry cleanup failed after account deletion for user {UserId}", userId);
            }
        }
        if (_pirSidecar is not null)
        {
            if (freedSlot is int slot)
            {
                try
                {
                    await _pirSidecar.DeleteSlotAsync(slot, ct);
                }
                catch (Exception ex) when (!ct.IsCancellationRequested)
                {
                    _logger.LogWarning(ex, "PIR sidecar slot wipe failed after account deletion for user {UserId}", userId);
                }
            }
            var sessionKeyIds = new List<string> { $"{userId:N}:default" };
            foreach (var id in deviceIds)
            {
                sessionKeyIds.Add($"{userId:N}:{id}");
                sessionKeyIds.Add($"{userId:N}:{id:N}");
            }
            foreach (var sessionKeyId in sessionKeyIds)
            {
                try
                {
                    await _pirSidecar.EvictSessionKeyAsync(sessionKeyId, ct);
                }
                catch (Exception ex) when (!ct.IsCancellationRequested)
                {
                    _logger.LogWarning(ex, "PIR sidecar session-key eviction failed after account deletion for user {UserId}", userId);
                }
            }
        }

        // Disconnect all live SignalR connections belonging to the deleted user's devices.
        foreach (var id in deviceIds)
        {
            try
            {
                _connections.DisconnectDevice(id);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "SEC-22: failed to disconnect device {DeviceId} after account deletion", id);
            }
        }

        return new DeleteAccountResponse(true, now);
    }
}
