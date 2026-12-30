using GdotChat.Application.Interfaces;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Infrastructure.Pir;

/// <summary>
/// EF Core persistence for PIR slot assignments. Each call uses its own short-lived scope/DbContext.
/// Writes are serialized within the process and check slot occupancy before saving; across processes the
/// unique index on SlotIndex is the final guard (a violation makes TrySaveAsync return false).
/// </summary>
public sealed class EfPirSlotAssignmentStore : IPirSlotAssignmentStore
{
    private static readonly SemaphoreSlim WriteGate = new(1, 1);
    private readonly Func<(AppDbContext Db, IDisposable? Scope)> _createDb;

    public EfPirSlotAssignmentStore(IServiceScopeFactory scopes)
    {
        _createDb = () =>
        {
            var scope = scopes.CreateScope();
            return (scope.ServiceProvider.GetRequiredService<AppDbContext>(), scope);
        };
    }

    public EfPirSlotAssignmentStore(Func<AppDbContext> createDb) { _createDb = () => (createDb(), null); }

    private async Task<T> WithDbAsync<T>(Func<AppDbContext, Task<T>> action)
    {
        var (db, scope) = _createDb();
        try
        {
            return await action(db);
        }
        finally
        {
            if (scope is not null) scope.Dispose();
            else await db.DisposeAsync();
        }
    }

    public Task<IReadOnlyList<PirSlotAssignmentRecord>> LoadAllAsync(CancellationToken ct = default) =>
        WithDbAsync<IReadOnlyList<PirSlotAssignmentRecord>>(async db => await db.PirSlotAssignments.AsNoTracking()
            .Select(a => new PirSlotAssignmentRecord(a.UserId, a.SlotIndex))
            .ToListAsync(ct));

    public Task<PirSlotAssignmentRecord?> FindAsync(Guid userId, CancellationToken ct = default) =>
        WithDbAsync(async db =>
        {
            var row = await db.PirSlotAssignments.AsNoTracking().FirstOrDefaultAsync(a => a.UserId == userId, ct);
            return row is null ? (PirSlotAssignmentRecord?)null : new PirSlotAssignmentRecord(row.UserId, row.SlotIndex);
        });

    public async Task<bool> TrySaveAsync(Guid userId, int slotIndex, int? expectedPreviousSlot, CancellationToken ct = default)
    {
        await WriteGate.WaitAsync(ct);
        try
        {
            return await WithDbAsync(async db =>
            {
                try
                {
                    if (await db.PirSlotAssignments.AnyAsync(a => a.SlotIndex == slotIndex && a.UserId != userId, ct))
                    {
                        return false;
                    }
                    var row = await db.PirSlotAssignments.FirstOrDefaultAsync(a => a.UserId == userId, ct);
                    if (row is null)
                    {
                        if (expectedPreviousSlot is not null && await db.PirSlotAssignments.AnyAsync(a => a.UserId == userId, ct)) return false;
                        db.PirSlotAssignments.Add(new PirSlotAssignment { UserId = userId, SlotIndex = slotIndex });
                    }
                    else
                    {
                        if (expectedPreviousSlot is null || row.SlotIndex != expectedPreviousSlot.Value) return false;
                        row.SlotIndex = slotIndex;
                    }
                    await db.SaveChangesAsync(ct);
                    return true;
                }
                catch (DbUpdateException)
                {
                    // Unique violation on SlotIndex or UserId: another writer won; caller reloads and retries.
                    return false;
                }
            });
        }
        finally
        {
            WriteGate.Release();
        }
    }

    public async Task DeleteAsync(Guid userId, CancellationToken ct = default)
    {
        await WriteGate.WaitAsync(ct);
        try
        {
            await WithDbAsync(async db =>
            {
                var row = await db.PirSlotAssignments.FirstOrDefaultAsync(a => a.UserId == userId, ct);
                if (row is not null)
                {
                    db.PirSlotAssignments.Remove(row);
                    await db.SaveChangesAsync(ct);
                }
                return true;
            });
        }
        finally
        {
            WriteGate.Release();
        }
    }
}
