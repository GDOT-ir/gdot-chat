using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Mapping;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace GdotChat.Application.Services;

public class UserService : IUserService
{
    private readonly DbContext _db;

    public UserService(DbContext db) => _db = db;

    public Task<User?> FindByUsernameAsync(string username, CancellationToken ct = default) =>
        _db.Set<User>().AsNoTracking().FirstOrDefaultAsync(u => u.Username == username && !u.IsDeleted, ct);

    public async Task<User> GetByIdAsync(Guid userId, CancellationToken ct = default)
    {
        var user = await _db.Set<User>().AsNoTracking().FirstOrDefaultAsync(u => u.Id == userId && !u.IsDeleted, ct);
        return user ?? throw new UserNotFoundException();
    }

    public async Task<IReadOnlyList<UserSummaryDto>> SearchByUsernameAsync(
        string query,
        int limit,
        CancellationToken ct = default)
    {
        var q = query.Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(q)) return Array.Empty<UserSummaryDto>();

        limit = Math.Clamp(limit, 1, 30);
        return await _db.Set<User>()
            .AsNoTracking()
            .Where(u => !u.IsDeleted && u.Username.StartsWith(q))
            .OrderBy(u => u.Username)
            .Take(limit)
            .Select(u => new UserSummaryDto(u.Id, u.Username))
            .ToListAsync(ct);
    }
}
