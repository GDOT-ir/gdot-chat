using System.Security.Cryptography;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Identity;

public interface ILinkSessionService
{
    Task<CreateLinkSessionResult> CreateAsync(CreateLinkSessionRequest request, CancellationToken ct = default);
    Task<LinkSessionDto> GetForApproverAsync(Guid linkId, string? secretBase64, CancellationToken ct = default);
    Task<SubmitDeviceListResult> ApproveAsync(Guid linkId, ApproveLinkSessionRequest request, Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default);
    Task SubmitCosignDraftAsync(Guid linkId, CosignDraftRequest request, Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default);
    Task<IReadOnlyList<CosignRequestDto>> ListCosignRequestsAsync(Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default);
    Task<SubmitDeviceListResult> CosignAsync(Guid linkId, CosignRequest request, Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default);
    Task<LinkSessionResultDto> GetResultAsync(Guid linkId, string? secretBase64, CancellationToken ct = default);
}

/// <summary>
/// Phase 1 step 8 (SEC-03, SEC-10, ARC-04): QR device linking. The server only relays: every
/// device-list rule (pending 48 h by one DSK, instant by MIK or two DSKs, veto) is enforced by
/// <see cref="DeviceListService"/> / <see cref="DeviceListValidator"/>, and the approval payload
/// is end-to-end encrypted to the new device's ephemeral key (the server cannot read it).
/// </summary>
public class LinkSessionService : ILinkSessionService
{
    public static readonly TimeSpan ApproveWindow = TimeSpan.FromMinutes(5);
    /// <summary>After approval the new device has this long (from creation) to collect it.</summary>
    public static readonly TimeSpan ResultWindow = TimeSpan.FromMinutes(30);
    public const int MaxApprovalBytes = 64 * 1024;

    private readonly DbContext _db;
    private readonly IDeviceListService _lists;
    private readonly IdentityOptions _options;
    private readonly IdentityClock _clock;
    private readonly IMessageNotifier? _notifier;

    public LinkSessionService(
        DbContext db,
        IDeviceListService lists,
        IOptions<IdentityOptions> options,
        IdentityClock? clock = null,
        IMessageNotifier? notifier = null)
    {
        _db = db;
        _lists = lists;
        _options = options.Value;
        _clock = clock ?? IdentityClock.System;
        _notifier = notifier;
    }


    private static byte[] B64(string? value, string field, int? exactLength = null, int? maxLength = null)
    {
        byte[] b;
        try { b = Convert.FromBase64String(value ?? ""); }
        catch (FormatException) { throw new InvalidDeviceListException("BAD_BASE64", $"{field} is not base64"); }
        if (exactLength is { } n && b.Length != n) throw new InvalidDeviceListException("BAD_LENGTH", $"{field} must be {n} bytes");
        if (maxLength is { } m && b.Length > m) throw new InvalidDeviceListException("BAD_LENGTH", $"{field} is larger than {m} bytes");
        if (b.Length == 0) throw new InvalidDeviceListException("BAD_LENGTH", $"{field} is empty");
        return b;
    }

    private static bool SecretMatches(LinkSession s, string? secretBase64)
    {
        byte[] secret;
        try { secret = Convert.FromBase64String(secretBase64 ?? ""); }
        catch (FormatException) { return false; }
        if (secret.Length != 32) return false;
        return CryptographicOperations.FixedTimeEquals(SHA256.HashData(secret), s.SecretHash);
    }

    /// <summary>Unknown / wrong secret / past its approve deadline all look the same (404).</summary>
    private async Task<LinkSession> LoadForApprovalAsync(Guid linkId, string? secretBase64, CancellationToken ct, bool tracking = false)
    {
        var q = tracking ? _db.Set<LinkSession>().AsTracking() : _db.Set<LinkSession>().AsNoTracking();
        var s = await q.FirstOrDefaultAsync(x => x.Id == linkId, ct);
        if (s is null || !SecretMatches(s, secretBase64) || s.ExpiresAt <= _clock.UtcNow) throw new LinkSessionNotFoundException();
        if (s.ApprovedAt is not null) throw new LinkSessionGoneException("this link was already approved");
        return s;
    }

    private static LinkSessionDto ToDto(LinkSession s, string status) => new(
        s.Id, s.NewDeviceId, s.RegistrationId,
        Convert.ToBase64String(s.IdentityKey), Convert.ToBase64String(s.DskPublic), s.HardwareLevel,
        Convert.ToBase64String(s.EphemeralPublic), s.ExpiresAt, status);

    public async Task<CreateLinkSessionResult> CreateAsync(CreateLinkSessionRequest r, CancellationToken ct = default)
    {
        var secretHash = B64(r.SecretHashBase64, "secretHash", exactLength: 32);
        var eph = B64(r.EphemeralPublicBase64, "ephemeralPublic", exactLength: 32);
        var identityKey = B64(r.IdentityKeyBase64, "identityKey", exactLength: 33);
        if (identityKey[0] != 0x05) throw new InvalidDeviceListException("BAD_KEY_PREFIX", "identityKey must start with 0x05");
        var dsk = B64(r.DskPublicBase64, "dskPublic", exactLength: 65);
        if (!DeviceListSignatures.IsValidP256Public(dsk)) throw new InvalidDeviceListException("BAD_DSK", "dskPublic is not a P-256 point");
        if (r.HwLevel is < 1 or > 4) throw new InvalidDeviceListException("BAD_ENUM", "hwLevel must be 1..4");
        var bundle = r.Device ?? throw new InvalidDeviceListException("MISSING_DEVICE_BUNDLE", "device bundle is required");
        if (bundle.SignedPreKey is null) throw new InvalidDeviceListException("MISSING_DEVICE_BUNDLE", "signedPreKey is required");
        if ((bundle.OneTimePreKeys?.Count ?? 0) > DeviceListService.MaxOneTimePreKeys)
            throw new InvalidDeviceListException("TOO_MANY_PREKEYS", $"at most {DeviceListService.MaxOneTimePreKeys} one-time prekeys");
        var spk = B64(bundle.SignedPreKey.PublicKeyBase64, "signedPreKey.publicKey");
        var spkSig = B64(bundle.SignedPreKey.SignatureBase64, "signedPreKey.signature");
        if (!SignedPreKeySignature.Verify(identityKey, spk, spkSig)) throw new InvalidSignedPreKeySignatureException();
        if (bundle.DeviceId == Guid.Empty) throw new InvalidDeviceListException("BAD_VALUE", "deviceId is required");
        if (await _db.Set<Device>().AnyAsync(d => d.Id == bundle.DeviceId, ct) ||
            await _db.Set<LinkSession>().AnyAsync(s => s.NewDeviceId == bundle.DeviceId, ct))
            throw new DeviceListConflictException("DEVICE_ID_TAKEN", "deviceId already exists");

        var now = _clock.UtcNow;
        var session = new LinkSession
        {
            Id = Guid.NewGuid(),
            SecretHash = secretHash,
            NewDeviceId = bundle.DeviceId,
            RegistrationId = bundle.RegistrationId,
            IdentityKey = identityKey,
            DskPublic = dsk,
            HardwareLevel = r.HwLevel,
            EphemeralPublic = eph,
            BundleJson = JsonSerializer.Serialize(bundle),
            CreatedAt = now,
            ExpiresAt = now + ApproveWindow,
        };
        _db.Set<LinkSession>().Add(session);
        try { await _db.SaveChangesAsync(ct); }
        catch (DbUpdateException) { throw new DeviceListConflictException("DEVICE_ID_TAKEN", "deviceId already has a link session"); }
        return new CreateLinkSessionResult(session.Id, session.ExpiresAt);
    }

    public async Task<LinkSessionDto> GetForApproverAsync(Guid linkId, string? secretBase64, CancellationToken ct = default)
    {
        var s = await LoadForApprovalAsync(linkId, secretBase64, ct);
        return ToDto(s, s.CosignDraft is null ? "waiting" : "cosign_pending");
    }

    /// <summary>The list must add exactly the session's device, with the session's keys.</summary>
    private static void EnsureAddsSessionDevice(LinkSession s, SignedDeviceList signed, Guid callerUserId)
    {
        if (signed.List.AccountId != callerUserId)
            throw new DeviceListForbiddenException("NOT_YOUR_ACCOUNT", "the list is for another account");
        var entry = signed.List.Devices.FirstOrDefault(d => d.DeviceId == s.NewDeviceId)
            ?? throw new InvalidDeviceListException("LINK_DEVICE_MISSING", "the list does not add the linking device");
        if (!entry.IdentityKey.AsSpan().SequenceEqual(s.IdentityKey) || !entry.DskPublic.AsSpan().SequenceEqual(s.DskPublic) ||
            (byte)entry.HwLevel != s.HardwareLevel || entry.AddedInVersion != signed.List.Version)
            throw new InvalidDeviceListException("LINK_DEVICE_MISMATCH", "the list's entry for the linking device does not match its keys");
    }

    private DeviceBundleDto Bundle(LinkSession s) =>
        JsonSerializer.Deserialize<DeviceBundleDto>(s.BundleJson) ?? throw new InvalidOperationException("corrupt link bundle");

    private static SignedDeviceList DecodeSigned(byte[] bytes)
    {
        try { return DeviceListCodec.DecodeSigned(bytes); }
        catch (DeviceListFormatException e) { throw new InvalidDeviceListException(e.Code, e.Message); }
    }

    private async Task MarkApprovedAsync(Guid linkId, Guid userId, byte[] ciphertext, CancellationToken ct)
    {
        var s = await _db.Set<LinkSession>().AsTracking().FirstAsync(x => x.Id == linkId, ct);
        s.ApprovedUserId = userId;
        s.ApprovedAt = _clock.UtcNow;
        s.ApprovalCiphertext = ciphertext;
        s.CosignDraft = null;
        await _db.SaveChangesAsync(ct);
    }

    public async Task<SubmitDeviceListResult> ApproveAsync(
        Guid linkId, ApproveLinkSessionRequest r, Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default)
    {
        var s = await LoadForApprovalAsync(linkId, r.SecretBase64, ct);
        if (s.CosignDraft is not null) throw new LinkSessionGoneException("this link is waiting for a co-signature");
        var ciphertext = B64(r.ApprovalCiphertextBase64, "approvalCiphertext", maxLength: MaxApprovalBytes);
        var wire = B64(r.SignedDeviceListBase64, "signedDeviceList");
        var signed = DecodeSigned(wire);
        EnsureAddsSessionDevice(s, signed, callerUserId);
        if (signed.Signer.Kind == ListSignerKind.DSK && signed.Signer.DeviceIdA != callerDeviceId)
            throw new DeviceListForbiddenException("SIGNER_NOT_CALLER", "a DSK-signed approval must be signed by the approving device");
        var result = await _lists.SubmitAsync(callerUserId, new SubmitDeviceListRequest(r.SignedDeviceListBase64, [Bundle(s)]), ct);
        await MarkApprovedAsync(linkId, callerUserId, ciphertext, ct);
        return result;
    }

    public async Task SubmitCosignDraftAsync(
        Guid linkId, CosignDraftRequest r, Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default)
    {
        var s = await LoadForApprovalAsync(linkId, r.SecretBase64, ct, tracking: true);
        if (s.CosignDraft is not null) throw new LinkSessionGoneException("this link already has a co-sign draft");
        var ciphertext = B64(r.ApprovalCiphertextBase64, "approvalCiphertext", maxLength: MaxApprovalBytes);
        var body = B64(r.DraftBodyBase64, "draftBody");
        var sig = B64(r.FirstSignatureBase64, "firstSignature", exactLength: 64);
        DeviceList list;
        try { list = DeviceListCodec.Decode(body); }
        catch (DeviceListFormatException e) { throw new InvalidDeviceListException(e.Code, e.Message); }
        // Shape check now (signature + full transition rules run at co-sign time).
        EnsureAddsSessionDevice(s, new SignedDeviceList(body, list, ListSigner.Dsk(callerDeviceId), [sig]), callerUserId);
        var signerDsk = await _db.Set<Device>().AsNoTracking()
            .Where(d => d.Id == callerDeviceId && d.UserId == callerUserId)
            .Select(d => d.DskPublic)
            .FirstOrDefaultAsync(ct);
        if (signerDsk is null || !DeviceListSignatures.VerifyP256(signerDsk, DeviceListHashing.ListSigMessage(body), sig))
            throw new InvalidDeviceListException(TransitionErrorCodes.BadSignature, "first co-sign signature does not verify");

        s.CosignDraft = DeviceListCodec.EncodeSigned(body, ListSigner.Dsk(callerDeviceId), [sig]);
        s.CosignFirstDeviceId = callerDeviceId;
        s.CosignUserId = callerUserId;
        s.ApprovalCiphertext = ciphertext;
        await _db.SaveChangesAsync(ct);

        if (_notifier is not null)
        {
            var others = await _db.Set<Device>().AsNoTracking()
                .Where(d => d.UserId == callerUserId && (d.State == GdotChat.Domain.Enums.DeviceState.Active || d.State == GdotChat.Domain.Enums.DeviceState.Pending) && d.Id != callerDeviceId && d.Id != s.NewDeviceId)
                .Select(d => d.Id)
                .ToListAsync(ct);
            try { await _notifier.NotifyCosignRequestedManyAsync(others, new CosignRequestedPayload(linkId, callerDeviceId), ct); }
            catch (Exception) when (!ct.IsCancellationRequested) { }
        }
    }

    public async Task<IReadOnlyList<CosignRequestDto>> ListCosignRequestsAsync(Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default)
    {
        var now = _clock.UtcNow;
        var rows = await _db.Set<LinkSession>().AsNoTracking()
            .Where(s => s.CosignUserId == callerUserId && s.CosignDraft != null && s.ApprovedAt == null &&
                        s.ExpiresAt > now && s.CosignFirstDeviceId != callerDeviceId)
            .OrderBy(s => s.CreatedAt)
            .ToListAsync(ct);
        return rows.Select(s =>
        {
            var draft = DeviceListCodec.DecodeSigned(s.CosignDraft!);
            return new CosignRequestDto(s.Id, s.CosignFirstDeviceId!.Value, Convert.ToBase64String(draft.Body),
                Convert.ToBase64String(draft.Sigs[0]), ToDto(s, "cosign_pending"));
        }).ToList();
    }

    public async Task<SubmitDeviceListResult> CosignAsync(
        Guid linkId, CosignRequest r, Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default)
    {
        var s = await _db.Set<LinkSession>().AsNoTracking().FirstOrDefaultAsync(x => x.Id == linkId, ct);
        if (s is null || s.CosignUserId != callerUserId || s.CosignDraft is null || s.ExpiresAt <= _clock.UtcNow)
            throw new LinkSessionNotFoundException();
        if (s.ApprovedAt is not null) throw new LinkSessionGoneException("this link was already approved");
        if (s.CosignFirstDeviceId == callerDeviceId)
            throw new DeviceListForbiddenException("SAME_DEVICE", "the second signature must come from another device");
        var sigB = B64(r.SignatureBase64, "signature", exactLength: 64);
        var draft = DeviceListCodec.DecodeSigned(s.CosignDraft);
        // DSK2 signers are in canonical (byte) order, signatures in the same order.
        var first = s.CosignFirstDeviceId!.Value;
        var firstLow = DeviceListCodec.GuidToBytes(first).AsSpan().SequenceCompareTo(DeviceListCodec.GuidToBytes(callerDeviceId)) < 0;
        var wire = firstLow
            ? DeviceListCodec.EncodeSigned(draft.Body, ListSigner.Dsk2(first, callerDeviceId), [draft.Sigs[0], sigB])
            : DeviceListCodec.EncodeSigned(draft.Body, ListSigner.Dsk2(callerDeviceId, first), [sigB, draft.Sigs[0]]);
        var result = await _lists.SubmitAsync(callerUserId, new SubmitDeviceListRequest(Convert.ToBase64String(wire), [Bundle(s)]), ct);
        await MarkApprovedAsync(linkId, callerUserId, s.ApprovalCiphertext!, ct);
        return result;
    }

    public async Task<LinkSessionResultDto> GetResultAsync(Guid linkId, string? secretBase64, CancellationToken ct = default)
    {
        var s = await _db.Set<LinkSession>().AsTracking().FirstOrDefaultAsync(x => x.Id == linkId, ct);
        if (s is null || !SecretMatches(s, secretBase64)) throw new LinkSessionNotFoundException();
        if (s.ConsumedAt is not null) throw new LinkSessionGoneException("this approval was already collected");
        var now = _clock.UtcNow;
        if (s.ApprovedAt is null)
        {
            if (s.ExpiresAt <= now) throw new LinkSessionNotFoundException();
            return new LinkSessionResultDto(s.CosignDraft is null ? "waiting" : "cosign_pending", null, null);
        }
        if (s.CreatedAt + ResultWindow <= now) throw new LinkSessionNotFoundException();
        s.ConsumedAt = now;
        var ciphertext = s.ApprovalCiphertext;
        s.ApprovalCiphertext = null;
        await _db.SaveChangesAsync(ct);
        return new LinkSessionResultDto("approved", s.ApprovedUserId, ciphertext is null ? null : Convert.ToBase64String(ciphertext));
    }
}
