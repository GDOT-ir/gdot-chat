using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Application.Transparency;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Identity;

public interface IDeviceListService
{
    /// <summary>POST v1/accounts — new MIK account from a MIK-signed list v1 (no password, no tokens yet).</summary>
    Task<CreateAccountResult> CreateAccountAsync(CreateAccountRequest request, CancellationToken ct = default);

    /// <summary>GET v1/accounts/username-available — pre-check before the recovery words are shown (no reservation).</summary>
    Task<UsernameAvailabilityDto> UsernameAvailableAsync(string? username, CancellationToken ct = default);

    /// <summary>POST v1/accounts/{userId}/device-lists — the next version; the signatures are the authentication.</summary>
    Task<SubmitDeviceListResult> SubmitAsync(Guid userId, SubmitDeviceListRequest request, CancellationToken ct = default);

    /// <summary>
    /// Step 10 recovery: the account and its current signed list for a MIK public key (the new phone
    /// has no token yet). 404 for an unknown MIK. The MIK public key is not secret (it is in every list).
    /// </summary>
    Task<RecoveryLookupDto> LookupByMikAsync(string? mikPublicBase64, CancellationToken ct = default);

    /// <summary>Accepted versions ≥ <paramref name="fromVersion"/> (oldest first, at most <paramref name="limit"/>).</summary>
    Task<IReadOnlyList<StoredDeviceListDto>> GetListsAsync(Guid userId, long fromVersion, int limit, CancellationToken ct = default);
}

/// <summary>
/// Phase 1 step 4. Applies a signed device list in ONE transaction: row lock on the user
/// (<c>SELECT … FOR UPDATE</c>), version compare-and-set, <see cref="DeviceListValidator"/> rules,
/// device rows, append-only list row and the KT leaf (step 5) — all or nothing.
/// </summary>
public class DeviceListService : IDeviceListService
{
    public const int MaxUsernameLength = UsernameRules.MaxLength;
    public const int MaxOneTimePreKeys = 200;

    private readonly DbContext _db;
    private readonly IKtLog _kt;
    private readonly IDeviceConnectionTerminator _connections;
    private readonly IdentityOptions _options;
    private readonly Func<long> _nowMs;
    private readonly IMessageNotifier? _notifier;
    private readonly ILogger<DeviceListService> _logger = NullLogger<DeviceListService>.Instance;

    public DeviceListService(
        DbContext db,
        IKtLog kt,
        IDeviceConnectionTerminator connections,
        IOptions<IdentityOptions> options,
        IdentityClock? clock = null,
        IMessageNotifier? notifier = null,
        ILogger<DeviceListService>? logger = null)
        : this(db, kt, connections, options, (clock ?? IdentityClock.System).NowMsFunc())
    {
        _notifier = notifier;
        if (logger is not null) _logger = logger;
    }

    public DeviceListService(DbContext db, IKtLog kt, IDeviceConnectionTerminator connections, IOptions<IdentityOptions> options, Func<long> nowMs)
    {
        _db = db;
        _kt = kt;
        _connections = connections;
        _options = options.Value;
        _nowMs = nowMs;
    }


    private static SignedDeviceList Decode(string? b64)
    {
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(b64 ?? "");
        }
        catch (FormatException)
        {
            throw new InvalidDeviceListException("BAD_BASE64", "signedDeviceListBase64 is not base64");
        }
        try
        {
            return DeviceListCodec.DecodeSigned(bytes);
        }
        catch (DeviceListFormatException e)
        {
            throw new InvalidDeviceListException(e.Code, e.Message);
        }
    }

    private void EnsureFresh(DeviceList list)
    {
        var skew = Math.Abs(_nowMs() - list.IssuedAt);
        if (skew > _options.MaxIssuedAtSkewSeconds * 1000L)
            throw new InvalidDeviceListException("ISSUED_AT_NOT_FRESH", "issuedAt is too far from the server clock");
    }

    private static void ThrowFor(TransitionResult r)
    {
        if (r.Ok) return;
        // 403: a device key tried a MIK-only removal, or the list is signed by another MIK (wrong recovery code).
        if (r.Code is TransitionErrorCodes.DskCannotRevoke or TransitionErrorCodes.MikChanged)
            throw new DeviceListForbiddenException(r.Code, r.Detail ?? "");
        throw new InvalidDeviceListException(r.Code!, r.Detail ?? "");
    }

    public async Task<UsernameAvailabilityDto> UsernameAvailableAsync(string? username, CancellationToken ct = default)
    {
        var normalized = UsernameRules.Normalize(username);
        if (!UsernameRules.IsValid(normalized))
            return new UsernameAvailabilityDto(normalized, false, "invalid");
        var taken = await _db.Set<User>().AnyAsync(u => u.Username == normalized, ct);
        return new UsernameAvailabilityDto(normalized, !taken, taken ? "taken" : null);
    }

    public async Task<CreateAccountResult> CreateAccountAsync(CreateAccountRequest request, CancellationToken ct = default)
    {
        var username = UsernameRules.Normalize(request.Username);
        if (!UsernameRules.IsValid(username))
            throw new InvalidDeviceListException(
                "BAD_USERNAME", $"username must be {UsernameRules.MinLength}..{UsernameRules.MaxLength} characters of a-z, 0-9 and _, starting with a letter");
        if (request.Device is null)
            throw new InvalidDeviceListException("MISSING_DEVICE_BUNDLE", "device bundle is required");

        var signed = Decode(request.SignedDeviceListBase64);
        var list = signed.List;
        ThrowFor(DeviceListValidator.ValidateGenesis(signed));
        EnsureFresh(list);
        if (list.Devices.Count != 1 || list.Devices[0].DeviceId != request.Device.DeviceId)
            throw new InvalidDeviceListException("BAD_FIRST_DEVICE", "list v1 must contain exactly the registering device");

        var entry = list.Devices[0];
        var listHash = DeviceListHashing.ListHash(signed.Body);

        await using var tx = await _db.Database.BeginTransactionAsync(ct);
        if (await _db.Set<User>().AnyAsync(u => u.Id == list.AccountId, ct))
            throw new DeviceListConflictException("ACCOUNT_EXISTS", "accountId already registered");
        if (await _db.Set<User>().AnyAsync(u => u.Username == username, ct))
            throw new UsernameTakenException();
        if (await _db.Set<Device>().AnyAsync(d => d.Id == entry.DeviceId, ct))
            throw new DeviceListConflictException("DEVICE_ID_TAKEN", "deviceId already exists");

        var now = DateTimeOffset.UtcNow;
        _db.Set<User>().Add(new User
        {
            Id = list.AccountId,
            Username = username,
            CreatedAt = now,
            MasterIdentityKey = list.MikPublic,
            UserSigningKey = list.UskPublic,
            CurrentDeviceListVersion = 1,
        });
        AddDevice(list.AccountId, entry, request.Device, now);
        AddStoredList(signed, listHash, now);
        await SaveOrConflictAsync(ct);
        await _kt.AppendAsync(list.AccountId, 1, listHash, list.IssuedAt, ct);
        await tx.CommitAsync(ct);

        return new CreateAccountResult(list.AccountId, entry.DeviceId, 1, Convert.ToBase64String(listHash));
    }

    public async Task<RecoveryLookupDto> LookupByMikAsync(string? mikPublicBase64, CancellationToken ct = default)
    {
        byte[] mik;
        try { mik = Convert.FromBase64String(mikPublicBase64 ?? ""); }
        catch (FormatException) { throw new InvalidDeviceListException("BAD_BASE64", "mik is not base64"); }
        if (mik.Length != 32) throw new InvalidDeviceListException("BAD_MIK", "mik must be 32 bytes");
        var user = await _db.Set<User>().AsNoTracking().FirstOrDefaultAsync(u => u.MasterIdentityKey == mik && !u.IsDeleted, ct)
            ?? throw new KtNotFoundException("No account for this recovery code");
        var row = await _db.Set<StoredDeviceList>().AsNoTracking()
            .FirstAsync(l => l.UserId == user.Id && l.Version == user.CurrentDeviceListVersion, ct);
        return new RecoveryLookupDto(user.Id, user.Username, row.Version, Convert.ToBase64String(row.SignedEnvelope));
    }

    public async Task<SubmitDeviceListResult> SubmitAsync(Guid userId, SubmitDeviceListRequest request, CancellationToken ct = default)
    {
        var next = Decode(request.SignedDeviceListBase64);
        if (next.List.AccountId != userId)
            throw new InvalidDeviceListException(TransitionErrorCodes.AccountMismatch, "list accountId does not match the route");
        EnsureFresh(next.List);
        var bundles = request.AddedDevices ?? [];

        var removedIds = new List<Guid>();
        byte[] listHash;
        await using (var tx = await _db.Database.BeginTransactionAsync(ct))
        {
            // Row lock: concurrent submissions for this account run one after another.
            var user = await _db.Set<User>()
                .FromSql($"""SELECT * FROM users WHERE "Id" = {userId} FOR UPDATE""")
                .AsTracking()
                .FirstOrDefaultAsync(ct)
                ?? throw new UserNotFoundException();
            if (user.IsDeleted)
                throw new UserNotFoundException();
            if (user.CurrentDeviceListVersion == 0 || user.MasterIdentityKey is null)
                throw new DeviceListConflictException("NO_DEVICE_LIST", "legacy account without a device list");
            if (next.List.Version <= user.CurrentDeviceListVersion)
                throw new DeviceListConflictException("STALE_VERSION", $"current version is {user.CurrentDeviceListVersion}");

            var prevRow = await _db.Set<StoredDeviceList>().AsNoTracking()
                .FirstAsync(l => l.UserId == userId && l.Version == user.CurrentDeviceListVersion, ct);
            var prev = DeviceListCodec.DecodeSigned(prevRow.SignedEnvelope);
            if (!next.List.MikPublic.AsSpan().SequenceEqual(user.MasterIdentityKey))
                throw new DeviceListForbiddenException(TransitionErrorCodes.MikChanged, "the MIK cannot change (wrong recovery code?)");

            ThrowFor(DeviceListValidator.Validate(prev, next));

            listHash = DeviceListHashing.ListHash(next.Body);
            var now = DateTimeOffset.UtcNow;
            var prevIds = prev.List.Devices.Select(d => d.DeviceId).ToHashSet();
            var added = next.List.Devices.Where(d => !prevIds.Contains(d.DeviceId)).ToList();
            var addedIds = added.Select(d => d.DeviceId).ToHashSet();
            // Step 10: a carried device whose identity key changed (MIK-certified rotation) needs a fresh
            // bundle too — its old signed prekey and one-time prekeys belong to the old identity key.
            var prevById = prev.List.Devices.ToDictionary(d => d.DeviceId);
            var rekeyed = next.List.Devices
                .Where(d => prevById.TryGetValue(d.DeviceId, out var o) && !o.IdentityKey.AsSpan().SequenceEqual(d.IdentityKey))
                .ToList();
            var needBundle = addedIds.Concat(rekeyed.Select(d => d.DeviceId)).ToHashSet();
            var bundleIds = bundles.Select(b => b.DeviceId).ToList();
            if (bundleIds.Count != bundleIds.Distinct().Count() || !needBundle.SetEquals(bundleIds))
                throw new InvalidDeviceListException(
                    "BUNDLES_MISMATCH", "addedDevices must hold exactly one bundle per added or re-keyed device");
            if (added.Count > 0 && await _db.Set<Device>().AnyAsync(d => addedIds.Contains(d.Id), ct))
                throw new DeviceListConflictException("DEVICE_ID_TAKEN", "an added deviceId already exists");

            foreach (var entry in added)
                AddDevice(userId, entry, bundles.First(b => b.DeviceId == entry.DeviceId), now);

            // Carried devices: follow the list (PENDING → ACTIVE, or still pending).
            var carried = next.List.Devices.Where(d => prevIds.Contains(d.DeviceId)).ToDictionary(d => d.DeviceId);
            removedIds = next.List.Removed.Select(r => r.DeviceId).ToList();
            var touched = carried.Keys.Concat(removedIds).ToList();
            var rows = await _db.Set<Device>().AsTracking()
                .Where(d => d.UserId == userId && touched.Contains(d.Id))
                .ToListAsync(ct);
            foreach (var row in rows)
            {
                if (carried.TryGetValue(row.Id, out var e))
                {
                    row.State = e.State == DeviceListDeviceState.ACTIVE ? DeviceState.Active : DeviceState.Pending;
                    row.ActivatesAt = e.ActivatesAt is { } at ? DateTimeOffset.FromUnixTimeMilliseconds(at) : null;
                }
            }
            foreach (var entry in rekeyed)
            {
                var row = rows.First(r => r.Id == entry.DeviceId);
                var bundle = bundles.First(b => b.DeviceId == entry.DeviceId);
                await _db.Set<SignedPreKey>().Where(k => k.DeviceId == row.Id).ExecuteDeleteAsync(ct);
                await _db.Set<OneTimePreKey>().Where(k => k.DeviceId == row.Id).ExecuteDeleteAsync(ct);
                await _db.Set<KyberPreKey>().Where(k => k.DeviceId == row.Id).ExecuteDeleteAsync(ct);
                row.IdentityKeyPublic = entry.IdentityKey;
                row.RegistrationId = bundle.RegistrationId;
                AddPreKeys(entry, bundle, now);
            }
            foreach (var removed in next.List.Removed)
            {
                var row = rows.FirstOrDefault(r => r.Id == removed.DeviceId);
                if (row is null) continue;
                row.State = removed.Reason == RemovalReason.VETO ? DeviceState.Vetoed : DeviceState.Revoked;
                // SEC-110: a removed device keeps no sealed-sender delivery credentials.
                row.DeliveryAccessKeyHash = null;
                row.AllowUnidentifiedFromAnyone = false;
                row.PushToken = null;
                row.PushPlatform = null;
                row.PushTokenUpdatedAt = null;
                row.LastSeenAt = now;
            }

            user.UserSigningKey = next.List.UskPublic;
            user.CurrentDeviceListVersion = next.List.Version;
            AddStoredList(next, listHash, now);
            await SaveOrConflictAsync(ct);

            if (removedIds.Count > 0)
            {
                // Same teardown as a destructive logout (SEC-04): token families, mailbox, unclaimed prekeys.
                await _db.Database.ExecuteSqlAsync($"""
                    UPDATE refresh_tokens
                    SET "RevokedAt" = COALESCE("RevokedAt", {now}), "SuccessorCiphertext" = NULL
                    WHERE "DeviceId" = ANY({removedIds.ToArray()})
                    """, ct);
                await _db.Set<MessageEnvelope>().Where(e => removedIds.Contains(e.RecipientDeviceId)).ExecuteDeleteAsync(ct);
                await _db.Set<OneTimePreKey>().Where(k => removedIds.Contains(k.DeviceId)).ExecuteDeleteAsync(ct);
                await _db.Set<KyberPreKey>().Where(k => removedIds.Contains(k.DeviceId)).ExecuteDeleteAsync(ct);
                // SEC-110: signed prekeys of revoked/vetoed devices are removed as well.
                await _db.Set<SignedPreKey>().Where(k => removedIds.Contains(k.DeviceId)).ExecuteDeleteAsync(ct);
            }

            await _kt.AppendAsync(userId, next.List.Version, listHash, next.List.IssuedAt, ct);
            await tx.CommitAsync(ct);
        }

        foreach (var id in removedIds) _connections.DisconnectDevice(id);
        await NotifyChangedAsync(userId, next, removedIds, ct);
        return new SubmitDeviceListResult(userId, next.List.Version, Convert.ToBase64String(listHash));
    }

    /// <summary>
    /// Step 8 SignalR: DeviceListChanged to the account's own devices and to devices of users who
    /// share a group with it (the server knows group membership; 1:1 peers re-fetch the list
    /// before encrypting). PendingDeviceAdded to own devices for each newly PENDING device.
    /// Best effort: a notification failure never fails the accepted submission.
    /// </summary>
    private async Task NotifyChangedAsync(Guid userId, SignedDeviceList next, List<Guid> removedIds, CancellationToken ct)
    {
        if (_notifier is null) return;
        try
        {
            var own = await _db.Set<Device>().AsNoTracking()
                .Where(d => d.UserId == userId && (d.State == GdotChat.Domain.Enums.DeviceState.Active || d.State == GdotChat.Domain.Enums.DeviceState.Pending))
                .Select(d => d.Id)
                .ToListAsync(ct);
            var groupIds = _db.Set<GroupMember>().Where(m => m.UserId == userId && m.LeftAt == null).Select(m => m.GroupId);
            var peerUserIds = _db.Set<GroupMember>()
                .Where(m => groupIds.Contains(m.GroupId) && m.LeftAt == null && m.UserId != userId)
                .Select(m => m.UserId);
            var peers = await _db.Set<Device>().AsNoTracking()
                .Where(d => peerUserIds.Contains(d.UserId) && (d.State == GdotChat.Domain.Enums.DeviceState.Active || d.State == GdotChat.Domain.Enums.DeviceState.Pending))
                .Select(d => d.Id)
                .ToListAsync(ct);
            var recipients = own.Concat(peers).Where(id => !removedIds.Contains(id)).Distinct().ToList();
            await _notifier.NotifyDeviceListChangedManyAsync(recipients, new DeviceListChangedPayload(userId, next.List.Version), ct);

            var addedPending = next.List.Devices
                .Where(d => d.State == DeviceListDeviceState.PENDING && d.AddedInVersion == next.List.Version && d.ActivatesAt is not null)
                .ToList();
            foreach (var p in addedPending)
            {
                var ownOthers = own.Where(id => id != p.DeviceId).ToList();
                await _notifier.NotifyPendingDeviceAddedManyAsync(
                    ownOthers, new PendingDeviceAddedPayload(userId, p.DeviceId, p.ActivatesAt!.Value, next.List.Version), ct);
            }
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            // Clients also re-fetch lists on their own; never fail an accepted list on a push error.
        }
    }

    public async Task<IReadOnlyList<StoredDeviceListDto>> GetListsAsync(Guid userId, long fromVersion, int limit, CancellationToken ct = default)
    {
        var isDeleted = await _db.Set<User>().AsNoTracking().AnyAsync(u => u.Id == userId && u.IsDeleted, ct);
        if (isDeleted) throw new UserNotFoundException();
        limit = Math.Clamp(limit, 1, 100);
        var rows = await _db.Set<StoredDeviceList>().AsNoTracking()
            .Where(l => l.UserId == userId && l.Version >= fromVersion)
            .OrderBy(l => l.Version)
            .Take(limit)
            .ToListAsync(ct);
        return rows.Select(r => new StoredDeviceListDto(
            r.Version, Convert.ToBase64String(r.ListHash), Convert.ToBase64String(r.SignedEnvelope), r.IssuedAtMs)).ToList();
    }

    private void AddDevice(Guid userId, DeviceListEntry entry, DeviceBundleDto bundle, DateTimeOffset now)
    {
        _db.Set<Device>().Add(new Device
        {
            Id = entry.DeviceId,
            UserId = userId,
            Name = "",
            RegistrationId = bundle.RegistrationId,
            IdentityKeyPublic = entry.IdentityKey,
            CreatedAt = now,
            LastSeenAt = now,
            DskPublic = entry.DskPublic,
            HardwareLevel = (DeviceHardwareLevel)(byte)entry.HwLevel,
            State = entry.State == DeviceListDeviceState.ACTIVE ? DeviceState.Active : DeviceState.Pending,
            ActivatesAt = entry.ActivatesAt is { } at ? DateTimeOffset.FromUnixTimeMilliseconds(at) : null,
            AddedInVersion = entry.AddedInVersion,
        });
        AddPreKeys(entry, bundle, now);
    }

    /// <summary>Signed prekey (verified against the identity key the list commits to) and one-time prekeys.</summary>
    private void AddPreKeys(DeviceListEntry entry, DeviceBundleDto bundle, DateTimeOffset now)
    {
        if (bundle.SignedPreKey is null)
            throw new InvalidDeviceListException("MISSING_DEVICE_BUNDLE", "signedPreKey is required");
        var otks = bundle.OneTimePreKeys ?? [];
        if (otks.Count > MaxOneTimePreKeys)
            throw new InvalidDeviceListException("TOO_MANY_PREKEYS", $"at most {MaxOneTimePreKeys} one-time prekeys");

        byte[] spkPublic, spkSignature;
        try
        {
            spkPublic = Convert.FromBase64String(bundle.SignedPreKey.PublicKeyBase64);
            spkSignature = Convert.FromBase64String(bundle.SignedPreKey.SignatureBase64);
        }
        catch (FormatException)
        {
            throw new InvalidDeviceListException("BAD_BASE64", "signed prekey is not base64");
        }
        // The SPK must be signed by the identity key the list commits to.
        if (!SignedPreKeySignature.Verify(entry.IdentityKey, spkPublic, spkSignature))
            throw new InvalidSignedPreKeySignatureException();

        _db.Set<SignedPreKey>().Add(new SignedPreKey
        {
            Id = Guid.NewGuid(),
            DeviceId = entry.DeviceId,
            KeyId = bundle.SignedPreKey.KeyId,
            PublicKey = spkPublic,
            Signature = spkSignature,
            CreatedAt = now,
        });
        foreach (var otk in otks)
        {
            byte[] pub;
            try { pub = Convert.FromBase64String(otk.PublicKeyBase64); }
            catch (FormatException) { throw new InvalidDeviceListException("BAD_BASE64", "one-time prekey is not base64"); }
            _db.Set<OneTimePreKey>().Add(new OneTimePreKey
            {
                Id = Guid.NewGuid(),
                DeviceId = entry.DeviceId,
                KeyId = otk.KeyId,
                PublicKey = pub,
                IsConsumed = false,
            });
        }

        var kyberKeys = bundle.KyberPreKeys ?? [];
        if (kyberKeys.Count > MaxOneTimePreKeys)
            throw new InvalidDeviceListException("TOO_MANY_PREKEYS", $"at most {MaxOneTimePreKeys} kyber prekeys");
        foreach (var kpk in kyberKeys)
        {
            byte[] kPub, kSig;
            try
            {
                kPub = Convert.FromBase64String(kpk.PublicKeyBase64);
                kSig = Convert.FromBase64String(kpk.SignatureBase64);
            }
            catch (FormatException)
            {
                throw new InvalidDeviceListException("BAD_BASE64", "kyber prekey is not base64");
            }
            if (!SignedPreKeySignature.VerifyKyberPreKey(entry.IdentityKey, kPub, kSig))
                throw new InvalidSignedPreKeySignatureException();
            _db.Set<KyberPreKey>().Add(new KyberPreKey
            {
                Id = Guid.NewGuid(),
                DeviceId = entry.DeviceId,
                KeyId = kpk.KeyId,
                PublicKey = kPub,
                Signature = kSig,
                IsLastResort = kpk.IsLastResort,
                IsConsumed = false,
                CreatedAt = now,
            });
        }
    }

    private void AddStoredList(SignedDeviceList signed, byte[] listHash, DateTimeOffset now)
    {
        _db.Set<StoredDeviceList>().Add(new StoredDeviceList
        {
            Id = Guid.NewGuid(),
            UserId = signed.List.AccountId,
            Version = signed.List.Version,
            PrevHash = signed.List.PrevHash,
            ListHash = listHash,
            Body = signed.Body,
            SignerKind = (short)signed.Signer.Kind,
            SignedEnvelope = DeviceListCodec.EncodeSigned(signed.Body, signed.Signer, signed.Sigs),
            IssuedAtMs = signed.List.IssuedAt,
            CreatedAt = now,
        });
    }

    private async Task SaveOrConflictAsync(CancellationToken ct)
    {
        try
        {
            await _db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException e)
        {
            var sqlState = GetPostgresSqlState(e);
            _logger.LogWarning(e, "Device list save failed with conflict (SqlState={SqlState})", sqlState ?? "unknown");
            throw MapSaveConflict(sqlState);
        }
    }

    private static string? GetPostgresSqlState(Exception? ex)
    {
        for (var cur = ex; cur is not null; cur = cur.InnerException)
        {
            if (cur.GetType().Name == "PostgresException")
                return cur.GetType().GetProperty("SqlState")?.GetValue(cur) as string;
        }
        return null;
    }

    private static DeviceListConflictException MapSaveConflict(string? sqlState) => sqlState switch
    {
        "23505" => new DeviceListConflictException("CONFLICT", "device list conflicts with existing state"),
        "40001" or "40P01" => new DeviceListConflictException("CONFLICT", "device list changed concurrently; retry"),
        _ => new DeviceListConflictException("CONFLICT", "device list changed concurrently or conflicts with existing state"),
    };
}
