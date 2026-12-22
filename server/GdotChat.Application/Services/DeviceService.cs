using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Mapping;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

public class DeviceService : IDeviceService
{
    private readonly GdotChat.Application.Identity.IdentityClock _identityClock;
    private readonly DbContext _db;
    private readonly IMessageNotifier _notifier;
    private readonly RelayOptions _relayOptions;

    public DeviceService(
        DbContext db,
        IMessageNotifier notifier,
        IOptions<RelayOptions> relayOptions,
        GdotChat.Application.Identity.IdentityClock? identityClock = null)
    {
        _identityClock = identityClock ?? GdotChat.Application.Identity.IdentityClock.System;
        _db = db;
        _notifier = notifier;
        _relayOptions = relayOptions.Value;
    }

    public async Task UploadPreKeysAsync(
        Guid callerDeviceId,
        Guid deviceId,
        UploadPreKeysRequest request,
        CancellationToken ct = default)
    {
        if (callerDeviceId != deviceId)
            throw new ForbiddenDeviceException();

        var device = await _db.Set<Device>()
            .AsNoTracking()
            .Where(d => d.Id == deviceId)
            .Select(d => new { d.Id, d.IdentityKeyPublic })
            .FirstOrDefaultAsync(ct)
            ?? throw new DeviceNotFoundException();

        var now = DateTimeOffset.UtcNow;

        var spkPublic = DtoMapper.FromBase64(request.SignedPreKey.PublicKeyBase64);
        var spkSignature = DtoMapper.FromBase64(request.SignedPreKey.SignatureBase64);
        SignedPreKeySignature.EnsureValid(device.IdentityKeyPublic, spkPublic, spkSignature);

        // Upsert signed pre-key by (device, keyId) so rotation with a new keyId always
        // inserts, and a retry with the same keyId does not violate the unique index.
        var existingSpk = await _db.Set<SignedPreKey>()
            .FirstOrDefaultAsync(
                k => k.DeviceId == device.Id && k.KeyId == request.SignedPreKey.KeyId,
                ct);

        if (existingSpk is null)
        {
            _db.Set<SignedPreKey>().Add(new SignedPreKey
            {
                Id = Guid.NewGuid(),
                DeviceId = device.Id,
                KeyId = request.SignedPreKey.KeyId,
                PublicKey = spkPublic,
                Signature = spkSignature,
                CreatedAt = now,
            });
        }
        else
        {
            existingSpk.PublicKey = spkPublic;
            existingSpk.Signature = spkSignature;
            existingSpk.CreatedAt = now;
        }

        var existingOtkIds = (await _db.Set<OneTimePreKey>()
                .Where(k => k.DeviceId == device.Id)
                .Select(k => k.KeyId)
                .ToListAsync(ct))
            .ToHashSet();

        foreach (var otk in request.OneTimePreKeys)
        {
            if (existingOtkIds.Contains(otk.KeyId))
                continue;

            _db.Set<OneTimePreKey>().Add(new OneTimePreKey
            {
                Id = Guid.NewGuid(),
                DeviceId = device.Id,
                KeyId = otk.KeyId,
                PublicKey = DtoMapper.FromBase64(otk.PublicKeyBase64),
                IsConsumed = false,
            });
        }

        if (request.LastResortKyberPreKey is not null)
        {
            var lrPub = DtoMapper.FromBase64(request.LastResortKyberPreKey.PublicKeyBase64);
            var lrSig = DtoMapper.FromBase64(request.LastResortKyberPreKey.SignatureBase64);
            SignedPreKeySignature.EnsureValidKyberPreKey(device.IdentityKeyPublic, lrPub, lrSig);

            var existingLr = await _db.Set<KyberPreKey>()
                .FirstOrDefaultAsync(
                    k => k.DeviceId == device.Id && k.KeyId == request.LastResortKyberPreKey.KeyId,
                    ct);
            if (existingLr is null)
            {
                _db.Set<KyberPreKey>().Add(new KyberPreKey
                {
                    Id = Guid.NewGuid(),
                    DeviceId = device.Id,
                    KeyId = request.LastResortKyberPreKey.KeyId,
                    PublicKey = lrPub,
                    Signature = lrSig,
                    IsLastResort = true,
                    IsConsumed = false,
                    CreatedAt = now,
                });
            }
            else
            {
                existingLr.PublicKey = lrPub;
                existingLr.Signature = lrSig;
                existingLr.IsLastResort = true;
                existingLr.IsConsumed = false;
                existingLr.CreatedAt = now;
            }
        }

        if (request.OneTimeKyberPreKeys is { Count: > 0 })
        {
            var existingKyberIds = (await _db.Set<KyberPreKey>()
                    .Where(k => k.DeviceId == device.Id)
                    .Select(k => k.KeyId)
                    .ToListAsync(ct))
                .ToHashSet();

            if (request.LastResortKyberPreKey is not null)
                existingKyberIds.Add(request.LastResortKyberPreKey.KeyId);

            foreach (var kpk in request.OneTimeKyberPreKeys)
            {
                if (existingKyberIds.Contains(kpk.KeyId))
                    continue;

                var kpkPub = DtoMapper.FromBase64(kpk.PublicKeyBase64);
                var kpkSig = DtoMapper.FromBase64(kpk.SignatureBase64);
                SignedPreKeySignature.EnsureValidKyberPreKey(device.IdentityKeyPublic, kpkPub, kpkSig);

                existingKyberIds.Add(kpk.KeyId);
                _db.Set<KyberPreKey>().Add(new KyberPreKey
                {
                    Id = Guid.NewGuid(),
                    DeviceId = device.Id,
                    KeyId = kpk.KeyId,
                    PublicKey = kpkPub,
                    Signature = kpkSig,
                    IsLastResort = false,
                    IsConsumed = false,
                    CreatedAt = now,
                });
            }
        }

        await _db.SaveChangesAsync(ct);
    }

    public async Task<PreKeyBundleDto> GetPreKeyBundleAsync(
        Guid userId,
        Guid deviceId,
        CancellationToken ct = default)
    {
        // Decision 2026-12-06 (1): a pending device's bundle is not served until it is activated.
        var device = await _db.Set<Device>()
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
            .FirstOrDefaultAsync(d => d.Id == deviceId && d.UserId == userId, ct)
            ?? throw new DeviceNotFoundException();

        var spk = await _db.Set<SignedPreKey>()
            .AsNoTracking()
            .Where(k => k.DeviceId == deviceId)
            .OrderByDescending(k => k.CreatedAt)
            .FirstOrDefaultAsync(ct)
            ?? throw new DeviceNotFoundException();

        await using var tx = await _db.Database.BeginTransactionAsync(ct);

        var otk = await _db.Set<OneTimePreKey>()
            .FromSqlInterpolated($"""
                SELECT "Id", "DeviceId", "KeyId", "PublicKey", "IsConsumed", "ConsumedAt"
                FROM one_time_pre_keys
                WHERE "DeviceId" = {deviceId} AND "IsConsumed" = false
                ORDER BY "KeyId"
                LIMIT 1
                FOR UPDATE SKIP LOCKED
                """)
            .AsTracking()
            .FirstOrDefaultAsync(ct);

        if (otk is null)
        {
            await tx.RollbackAsync(ct);
            throw new PreKeysExhaustedException();
        }

        otk.IsConsumed = true;
        otk.ConsumedAt = DateTimeOffset.UtcNow;

        // Atomically claim one unconsumed one-time Kyber-1024 prekey; fall back to newest last-resort Kyber prekey.
        var kyber = await _db.Set<KyberPreKey>()
            .FromSqlInterpolated($"""
                SELECT "Id", "DeviceId", "KeyId", "PublicKey", "Signature", "IsLastResort", "IsConsumed", "CreatedAt", "ConsumedAt"
                FROM kyber_pre_keys
                WHERE "DeviceId" = {deviceId} AND "IsLastResort" = false AND "IsConsumed" = false
                ORDER BY "KeyId"
                LIMIT 1
                FOR UPDATE SKIP LOCKED
                """)
            .AsTracking()
            .FirstOrDefaultAsync(ct);

        if (kyber is not null)
        {
            kyber.IsConsumed = true;
            kyber.ConsumedAt = DateTimeOffset.UtcNow;
        }
        else
        {
            kyber = await _db.Set<KyberPreKey>()
                .AsNoTracking()
                .Where(k => k.DeviceId == deviceId && k.IsLastResort)
                .OrderByDescending(k => k.CreatedAt)
                .FirstOrDefaultAsync(ct);
        }

        await _db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);

        var remaining = await CountAvailableOneTimePreKeysAsync(deviceId, ct);
        if (remaining < _relayOptions.PreKeyLowThreshold)
        {
            await _notifier.NotifyPreKeysLowAsync(deviceId, remaining, ct);
        }

        return DtoMapper.ToBundleDto(device, spk, otk, kyber);
    }

    public async Task<IReadOnlyList<OwnDeviceSummaryDto>> ListDevicesForUserAsync(
        Guid userId,
        CancellationToken ct = default)
    {
        // Only devices that may receive messages (pending devices are hidden until activated).
        return await _db.Set<Device>()
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
            .Where(d => d.UserId == userId)
            .OrderByDescending(d => d.LastSeenAt)
            .Select(d => new OwnDeviceSummaryDto(d.Id, d.Name, d.RegistrationId, d.AppVersion))
            .ToListAsync(ct);
    }

    public Task<int> CountAvailableOneTimePreKeysAsync(Guid deviceId, CancellationToken ct = default) =>
        _db.Set<OneTimePreKey>().CountAsync(k => k.DeviceId == deviceId && !k.IsConsumed, ct);
}
