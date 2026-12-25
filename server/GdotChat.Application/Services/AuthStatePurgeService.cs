using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

/// <summary>
/// PERF-18 / PERF-23: purges expired <c>refresh_tokens</c>, <c>link_sessions</c>, and <c>auth_challenges</c> in bounded SQL batches.
/// Refresh tokens are filtered by <c>ExpiresAt</c> ONLY (never <c>RevokedAt</c>) so rotated
/// tokens stay available for reuse/theft detection throughout their entire lifetime plus the
/// retention safety margin.
/// </summary>
public sealed class AuthStatePurgeService : IAuthStatePurgeService
{
    private readonly DbContext _db;
    private readonly AuthStatePurgeOptions _options;
    private readonly ILogger<AuthStatePurgeService> _logger;
    private readonly IdentityClock _linkClock;
    private readonly TimeProvider _refreshTimeProvider;

    public AuthStatePurgeService(
        DbContext db,
        IOptions<AuthStatePurgeOptions> options,
        ILogger<AuthStatePurgeService> logger,
        IdentityClock? clock = null,
        TimeProvider? timeProvider = null)
    {
        _db = db;
        _options = options.Value;
        _logger = logger;
        _linkClock = clock ?? IdentityClock.System;
        _refreshTimeProvider = timeProvider ?? TimeProvider.System;
    }

    public async Task<AuthStatePurgeResult> PurgeExpiredAsync(CancellationToken ct = default)
    {
        var batchSize = _options.EffectiveBatchSize;
        // Refresh token lifetimes use the real clock (see IdentityClock docs);
        // link session lifetimes use IdentityClock (matching LinkSessionService).
        var refreshCutoff = _refreshTimeProvider.GetUtcNow()
            .AddDays(-_options.EffectiveRefreshTokenRetentionDays);
        var linkCutoff = _linkClock.UtcNow
            .AddHours(-_options.EffectiveLinkSessionRetentionHours);
        var challengeCutoff = _refreshTimeProvider.GetUtcNow()
            .AddHours(-_options.EffectiveAuthChallengeRetentionHours);

        var refreshDeleted = 0;
        // CRITICAL (theft detection): filter ONLY by ExpiresAt, never by RevokedAt.
        // Deleting a revoked-but-unexpired row turns reuse after RefreshReuseTheftGrace into
        // "unknown token" (InvalidCredentialsException) instead of RefreshTokenReuseException.
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var deleted = await _db.Set<RefreshToken>()
                .Where(t => t.ExpiresAt < refreshCutoff)
                .OrderBy(t => t.Id)
                .Take(batchSize)
                .ExecuteDeleteAsync(ct);
            refreshDeleted += deleted;
            if (deleted < batchSize)
                break;
        }

        var linkDeleted = 0;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var deleted = await _db.Set<LinkSession>()
                .Where(s => s.ExpiresAt < linkCutoff)
                .OrderBy(s => s.Id)
                .Take(batchSize)
                .ExecuteDeleteAsync(ct);
            linkDeleted += deleted;
            if (deleted < batchSize)
                break;
        }

        var challengeDeleted = 0;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var deleted = await _db.Set<AuthChallenge>()
                .Where(c => c.ExpiresAt < challengeCutoff)
                .OrderBy(c => c.Id)
                .Take(batchSize)
                .ExecuteDeleteAsync(ct);
            challengeDeleted += deleted;
            if (deleted < batchSize)
                break;
        }

        if (refreshDeleted > 0 || linkDeleted > 0 || challengeDeleted > 0)
        {
            _logger.LogInformation(
                "Auth state purge removed {RefreshTokenCount} refresh tokens, {LinkSessionCount} link sessions, and {AuthChallengeCount} auth challenges",
                refreshDeleted,
                linkDeleted,
                challengeDeleted);
        }

        return new AuthStatePurgeResult(refreshDeleted, linkDeleted, challengeDeleted);
    }
}
