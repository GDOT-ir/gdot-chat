using GdotChat.Application.Interfaces;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace GdotChat.Application.Services;

public class SessionResetService : ISessionResetService
{
    private readonly GdotChat.Application.Identity.IdentityClock _identityClock;
    private readonly DbContext _db;
    private readonly IMessageNotifier _notifier;
    private readonly ISessionResetRateLimiter _rateLimiter;

    public SessionResetService(
        DbContext db,
        IMessageNotifier notifier,
        ISessionResetRateLimiter rateLimiter,
        GdotChat.Application.Identity.IdentityClock? identityClock = null)
    {
        _identityClock = identityClock ?? GdotChat.Application.Identity.IdentityClock.System;
        _db = db;
        _notifier = notifier;
        _rateLimiter = rateLimiter;
    }

    public async Task RequestAsync(
        Guid callerDeviceId,
        Guid callerUserId,
        Guid targetDeviceId,
        CancellationToken ct = default)
    {
        if (targetDeviceId == callerDeviceId)
            throw new InvalidMessageRequestException("Cannot request session reset to self");

        var targetExists = await _db.Set<Device>()
            .AsNoTracking()
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
            .AnyAsync(d => d.Id == targetDeviceId, ct);
        if (!targetExists)
            throw new DeviceNotFoundException();

        if (!_rateLimiter.TryAcquire(callerDeviceId, targetDeviceId, out var retryAfter))
            throw new SessionResetRateLimitedException(retryAfter);

        await _notifier.NotifySessionResetRequestedAsync(
            targetDeviceId,
            callerDeviceId,
            callerUserId,
            ct);
    }
}
