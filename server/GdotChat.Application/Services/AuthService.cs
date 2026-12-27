using System.Data;
using System.Security.Cryptography;
using GdotChat.Application.Identity;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

public class AuthService : IAuthService
{
    /// <summary>
    /// Concurrent refresh losers (same token, same moment) must receive the same
    /// successor pair (idempotent rotation). Reuse after this window is theft.
    /// </summary>
    internal static readonly TimeSpan RefreshReuseTheftGrace = TimeSpan.FromSeconds(5);

    private readonly DbContext _db;
    private readonly IJwtTokenService _jwtTokenService;
    private readonly IRefreshSuccessorProtector _successorProtector;
    private readonly JwtOptions _jwtOptions;
    private readonly IDeviceConnectionTerminator _connections;
    private readonly IdentityOptions _identity;
    private readonly ILoginChallengeRateLimiter _challengeLimiter;

    public AuthService(
        DbContext db,
        IJwtTokenService jwtTokenService,
        IRefreshSuccessorProtector successorProtector,
        IOptions<JwtOptions> jwtOptions,
        IDeviceConnectionTerminator connections,
        IOptions<IdentityOptions> identityOptions,
        ILoginChallengeRateLimiter challengeLimiter)
    {
        _identity = identityOptions.Value;
        _challengeLimiter = challengeLimiter;
        _db = db;
        _jwtTokenService = jwtTokenService;
        _successorProtector = successorProtector;
        _jwtOptions = jwtOptions.Value;
        _connections = connections;
    }

    public async Task<AuthResultDto> RefreshAsync(string refreshToken, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(refreshToken))
            throw new InvalidCredentialsException();

        var hash = _jwtTokenService.HashRefreshToken(refreshToken);
        var now = DateTimeOffset.UtcNow;

        await using var tx = await _db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);

        // Atomic claim: only one concurrent refresh can revoke the active token.
        var claimed = await _db.Database.ExecuteSqlAsync($"""
            UPDATE refresh_tokens
            SET "RevokedAt" = {now}
            WHERE "TokenHash" = {hash}
              AND "RevokedAt" IS NULL
              AND "ExpiresAt" > {now}
            """, ct);

        if (claimed == 1)
        {
            var stored = await _db.Set<RefreshToken>()
                .AsTracking()
                .FirstAsync(t => t.TokenHash == hash, ct);

            var device = await _db.Set<Device>()
                .AsNoTracking()
                .Include(d => d.User)
                .FirstAsync(d => d.Id == stored.DeviceId, ct);

            // SEC-14: a logged-out, vetoed or revoked device never gets new tokens — and its whole
            // token family dies (a pending device may still refresh; it just cannot talk to anyone).
            if (device.User.IsDeleted || !DeviceDelivery.IsLive(device))
            {
                await RevokeAllActiveForDeviceAsync(device.Id, now, ct);
                stored.SuccessorCiphertext = null;
                await _db.SaveChangesAsync(ct);
                await tx.CommitAsync(ct);
                throw new InvalidCredentialsException();
            }

            var (result, successorId) = await IssueTokensAsync(device.User, device, ct);
            stored.ReplacedByTokenId = successorId;
            stored.SuccessorCiphertext = _successorProtector.Protect(result);
            await _db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            return result;
        }

        var existing = await _db.Set<RefreshToken>()
            .AsTracking()
            .FirstOrDefaultAsync(t => t.TokenHash == hash, ct);

        if (existing is null)
        {
            await tx.RollbackAsync(ct);
            throw new InvalidCredentialsException();
        }

        if (existing.RevokedAt is not null)
        {
            var revokedAge = now - existing.RevokedAt.Value;
            if (revokedAge <= RefreshReuseTheftGrace)
            {
                var payload = await WaitForSuccessorCiphertextAsync(existing, hash, ct);
                if (payload is null)
                {
                    await tx.RollbackAsync(ct);
                    throw new InvalidCredentialsException();
                }

                await tx.CommitAsync(ct);
                try
                {
                    return _successorProtector.Unprotect(payload);
                }
                catch (Exception ex) when (ex is System.Security.Cryptography.CryptographicException or FormatException)
                {
                    // SEC-64: reject legacy/corrupt successor payloads cleanly as invalid credentials.
                    throw new InvalidCredentialsException();
                }
            }

            existing.SuccessorCiphertext = null;
            await RevokeAllActiveForDeviceAsync(existing.DeviceId, now, ct);
            await _db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            throw new RefreshTokenReuseException();
        }

        await tx.RollbackAsync(ct);
        throw new InvalidCredentialsException();
    }

    /// <summary>
    /// Concurrent losers may observe RevokedAt before the winner commits SuccessorCiphertext.
    /// Poll briefly (no wall-clock sleep in callers — uses cancellation-friendly delays).
    /// </summary>
    private async Task<string?> WaitForSuccessorCiphertextAsync(
        RefreshToken existing,
        string hash,
        CancellationToken ct)
    {
        if (!string.IsNullOrEmpty(existing.SuccessorCiphertext))
            return existing.SuccessorCiphertext;

        for (var i = 0; i < 20; i++)
        {
            await Task.Delay(25, ct);
            var row = await _db.Set<RefreshToken>()
                .AsNoTracking()
                .FirstOrDefaultAsync(t => t.TokenHash == hash, ct);
            if (!string.IsNullOrEmpty(row?.SuccessorCiphertext))
                return row.SuccessorCiphertext;
        }

        return null;
    }

    public async Task LogoutDeviceAsync(Guid userId, Guid deviceId, CancellationToken ct = default)
    {
        var now = DateTimeOffset.UtcNow;
        await using (var tx = await _db.Database.BeginTransactionAsync(ct))
        {
            var device = await _db.Set<Device>()
                .AsTracking()
                .FirstOrDefaultAsync(d => d.Id == deviceId && d.UserId == userId, ct);
            if (device is not null)
            {
                // Whole family: every token row of this device, active or rotated (and any grace successor).
                await _db.Database.ExecuteSqlAsync($"""
                    UPDATE refresh_tokens
                    SET "RevokedAt" = COALESCE("RevokedAt", {now}), "SuccessorCiphertext" = NULL
                    WHERE "DeviceId" = {deviceId}
                    """, ct);
                // Step 11 (IsActive dropped): logged out unless the signed list already removed it.
                if (DeviceDelivery.IsLive(device)) device.State = DeviceState.LoggedOut;
                device.PushToken = null;
                device.PushPlatform = null;
                device.PushTokenUpdatedAt = null;
                device.LastSeenAt = now;
                // SEC-112: parity with revoke/veto (SEC-110). A logged-out device keeps no delivery credentials.
                DeviceCredentialCleanup.ClearDeliveryCredentialColumns(device);
                await _db.SaveChangesAsync(ct);
                // Nobody can ever read these: the phone wiped the keys.
                await _db.Set<MessageEnvelope>()
                    .Where(e => e.RecipientDeviceId == deviceId)
                    .ExecuteDeleteAsync(ct);
                // SEC-112: and no prekeys remain for a device that can never log in again.
                await DeviceCredentialCleanup.DeletePreKeysAsync(_db, [deviceId], ct);
            }

            await tx.CommitAsync(ct);
        }

        // After commit: a reconnect now fails token validation (device inactive).
        _connections.DisconnectDevice(deviceId);
    }

    public async Task<LoginChallengeDto> CreateChallengeAsync(Guid deviceId, CancellationToken ct = default)
    {
        if (deviceId == Guid.Empty) throw new InvalidMessageRequestException("deviceId is required");
        if (!_challengeLimiter.TryAcquire(deviceId, out var retryAfter)) throw new DeviceLinkRateLimitedException(retryAfter);

        var now = DateTimeOffset.UtcNow;
        // Millisecond precision so the signed issuedAt equals the stored one exactly.
        now = DateTimeOffset.FromUnixTimeMilliseconds(now.ToUnixTimeMilliseconds());
        var nonce = RandomNumberGenerator.GetBytes(LoginChallengeMessage.NonceLength);
        var challenge = new AuthChallenge
        {
            Id = Guid.NewGuid(),
            DeviceId = deviceId,
            NonceHash = SHA256.HashData(nonce),
            IssuedAt = now,
            ExpiresAt = now.AddSeconds(Math.Clamp(_identity.ChallengeTtlSeconds, 10, 600)),
        };
        _db.Set<AuthChallenge>().Add(challenge);
        await _db.SaveChangesAsync(ct);
        // PERF-23: expired auth_challenges are purged in bounded batches by AuthStatePurgeWorker.

        return new LoginChallengeDto(
            challenge.Id,
            Convert.ToBase64String(nonce),
            challenge.IssuedAt.ToUnixTimeMilliseconds(),
            challenge.ExpiresAt.ToUnixTimeMilliseconds(),
            _identity.LoginOrigin);
    }

    public async Task<AuthResultDto> VerifyChallengeAsync(VerifyChallengeRequest request, CancellationToken ct = default)
    {
        byte[] nonce, idSig, dskSig;
        try
        {
            nonce = Convert.FromBase64String(request.NonceBase64 ?? "");
            idSig = Convert.FromBase64String(request.IdentitySignatureBase64 ?? "");
            dskSig = Convert.FromBase64String(request.DskSignatureBase64 ?? "");
        }
        catch (FormatException)
        {
            throw new InvalidCredentialsException();
        }
        if (nonce.Length != LoginChallengeMessage.NonceLength) throw new InvalidCredentialsException();

        var now = DateTimeOffset.UtcNow;
        // Single use: the challenge is burnt by the first attempt, right or wrong.
        var consumed = await _db.Database.ExecuteSqlAsync($"""
            UPDATE auth_challenges
            SET "ConsumedAt" = {now}
            WHERE "Id" = {request.ChallengeId}
              AND "DeviceId" = {request.DeviceId}
              AND "ConsumedAt" IS NULL
              AND "ExpiresAt" > {now}
            """, ct);
        if (consumed != 1) throw new InvalidCredentialsException();

        var challenge = await _db.Set<AuthChallenge>().AsNoTracking().FirstAsync(c => c.Id == request.ChallengeId, ct);
        if (!CryptographicOperations.FixedTimeEquals(SHA256.HashData(nonce), challenge.NonceHash))
            throw new InvalidCredentialsException();

        var device = await _db.Set<Device>()
            .Include(d => d.User)
            .AsTracking()
            .FirstOrDefaultAsync(d => d.Id == request.DeviceId, ct);
        // Only MIK devices (with a DSK) that are ACTIVE or PENDING; same error for every failure.
        if (device is null
            || device.User.IsDeleted
            || device.DskPublic is null
            || device.User.MasterIdentityKey is null
            || !DeviceDelivery.IsLive(device))
            throw new InvalidCredentialsException();

        var message = LoginChallengeMessage.Build(nonce, device.Id, _identity.LoginOrigin, challenge.IssuedAt.ToUnixTimeMilliseconds());
        var idOk = XEdDsa.Verify(device.IdentityKeyPublic, message, idSig);
        var dskOk = P256Verify.Verify(device.DskPublic, message, dskSig);
        if (!(idOk & dskOk)) throw new InvalidCredentialsException();

        device.LastSeenAt = now;
        await _db.SaveChangesAsync(ct);
        var (result, _) = await IssueTokensAsync(device.User, device, ct);
        return result;
    }

    private async Task RevokeAllActiveForDeviceAsync(Guid deviceId, DateTimeOffset now, CancellationToken ct)
    {
        // PERF-21: single-statement bulk revoke inside the caller transaction.
        await _db.Set<RefreshToken>()
            .Where(t => t.DeviceId == deviceId && t.RevokedAt == null)
            .ExecuteUpdateAsync(s => s
                .SetProperty(t => t.RevokedAt, now)
                .SetProperty(t => t.SuccessorCiphertext, (string?)null), ct);

        // Keep any tracked RefreshToken entities for this device in sync with the DB row so a
        // subsequent SaveChangesAsync cannot overwrite RevokedAt or SuccessorCiphertext.
        foreach (var entry in _db.ChangeTracker.Entries<RefreshToken>())
        {
            if (entry.Entity.DeviceId == deviceId && entry.Entity.RevokedAt is null)
            {
                entry.Entity.RevokedAt = now;
                entry.Entity.SuccessorCiphertext = null;
                var revokedProp = entry.Property(t => t.RevokedAt);
                revokedProp.OriginalValue = now;
                revokedProp.IsModified = false;
                var succProp = entry.Property(t => t.SuccessorCiphertext);
                succProp.OriginalValue = null;
                succProp.IsModified = false;
            }
        }
    }

    private async Task<(AuthResultDto Result, Guid RefreshTokenId)> IssueTokensAsync(
        User user,
        Device device,
        CancellationToken ct)
    {
        var accessToken = _jwtTokenService.CreateAccessToken(user, device);
        var notifyToken = _jwtTokenService.CreateNotifyToken(user, device);
        var notifyExpiresAt = _jwtTokenService.GetNotifyTokenExpiry();
        var refreshPlain = _jwtTokenService.CreateRefreshTokenPlaintext();
        var refreshHash = _jwtTokenService.HashRefreshToken(refreshPlain);
        var refreshDays = Math.Max(1, _jwtOptions.RefreshTokenDays);
        var id = Guid.NewGuid();

        _db.Set<RefreshToken>().Add(new RefreshToken
        {
            Id = id,
            DeviceId = device.Id,
            TokenHash = refreshHash,
            ExpiresAt = DateTimeOffset.UtcNow.AddDays(refreshDays),
        });
        await _db.SaveChangesAsync(ct);

        var result = new AuthResultDto(
            accessToken,
            refreshPlain,
            user.Id,
            device.Id,
            _jwtTokenService.GetAccessTokenExpiry(),
            notifyToken,
            notifyExpiresAt);
        return (result, id);
    }

    public async Task<NotifyTokenDto> IssueNotifyTokenAsync(Guid userId, Guid deviceId, CancellationToken ct = default)
    {
        var device = await _db.Set<Device>()
            .AsNoTracking()
            .Include(d => d.User)
            .FirstOrDefaultAsync(d => d.Id == deviceId && d.UserId == userId, ct);

        if (device is null || device.User.IsDeleted || !DeviceDelivery.IsLive(device))
            throw new InvalidCredentialsException();

        var token = _jwtTokenService.CreateNotifyToken(device.User, device);
        var expiresAt = _jwtTokenService.GetNotifyTokenExpiry();
        return new NotifyTokenDto(token, expiresAt);
    }
}
