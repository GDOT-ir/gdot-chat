using System.Collections.Concurrent;
using System.Security.Cryptography;
using GdotChat.Application.Interfaces;

namespace GdotChat.Infrastructure.Pir;

/// <summary>
/// In-memory PIR slot registry. Queries are served from memory. When an <see cref="IPirSlotAssignmentStore"/>
/// is supplied, assignments are loaded at startup and every assign/rotate/delete is written to the database
/// before the in-memory maps change, so assignments survive restarts and the unique SlotIndex index
/// prevents two users from ever sharing a slot.
/// </summary>
public sealed class InMemoryPirSlotRegistry : IPirSlotRegistry
{
    private readonly ConcurrentDictionary<Guid, int> _userToSlot = new();
    private readonly ConcurrentDictionary<int, Guid> _slotToUser = new();
    private readonly object _allocLock = new();
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly IPirSlotAssignmentStore? _store;

    public InMemoryPirSlotRegistry() { }

    public InMemoryPirSlotRegistry(IPirSlotAssignmentStore store) => _store = store;

    public int GetOrAssignSlot(Guid userId, int capacity)
    {
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(capacity, 0);
        if (_userToSlot.TryGetValue(userId, out var existing) && existing < capacity)
        {
            return existing;
        }
        lock (_allocLock)
        {
            if (_userToSlot.TryGetValue(userId, out existing) && existing < capacity)
            {
                return existing;
            }
            var slot = PickRandomFreeSlotLocked(capacity, excludeSlot: null);
            SetLocked(userId, slot);
            return slot;
        }
    }

    public (int? PreviousSlot, int NewSlot) RotateSlot(Guid userId, int capacity)
    {
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(capacity, 0);
        lock (_allocLock)
        {
            var prev = RemoveLocked(userId);
            var next = PickRandomFreeSlotLocked(capacity, excludeSlot: prev);
            SetLocked(userId, next);
            return (prev, next);
        }
    }

    public int? RemoveUser(Guid userId)
    {
        lock (_allocLock)
        {
            return RemoveLocked(userId);
        }
    }

    public async Task LoadAsync(CancellationToken ct = default)
    {
        if (_store is null) return;
        var rows = await _store.LoadAllAsync(ct);
        lock (_allocLock)
        {
            _userToSlot.Clear();
            _slotToUser.Clear();
            foreach (var row in rows)
            {
                SetLocked(row.UserId, row.SlotIndex);
            }
        }
    }

    public async Task<int> GetOrAssignSlotAsync(Guid userId, int capacity, CancellationToken ct = default)
    {
        if (_store is null) return GetOrAssignSlot(userId, capacity);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(capacity, 0);
        // The database is the source of truth: another server process may have rotated or deleted this user's slot.
        var current = await _store.FindAsync(userId, ct);
        if (current is not null && current.Value.SlotIndex < capacity && IsCached(userId, current.Value.SlotIndex))
        {
            return current.Value.SlotIndex;
        }
        await _writeLock.WaitAsync(ct);
        try
        {
            for (var attempt = 0; attempt < 8; attempt++)
            {
                var persisted = await _store.FindAsync(userId, ct);
                await RefreshIfCacheDiffersAsync(userId, persisted, ct);
                if (persisted is not null && persisted.Value.SlotIndex < capacity)
                {
                    lock (_allocLock) SetLocked(userId, persisted.Value.SlotIndex);
                    return persisted.Value.SlotIndex;
                }
                int candidate;
                lock (_allocLock) candidate = PickRandomFreeSlotLocked(capacity, excludeSlot: null);
                if (persisted is not null)
                {
                    // Existing assignment is outside the current capacity: move it.
                    if (await _store.TrySaveAsync(userId, candidate, persisted.Value.SlotIndex, ct))
                    {
                        lock (_allocLock) SetLocked(userId, candidate);
                        return candidate;
                    }
                }
                else if (await _store.TrySaveAsync(userId, candidate, null, ct))
                {
                    lock (_allocLock) SetLocked(userId, candidate);
                    return candidate;
                }
                await ReloadLockedAsync(ct);
            }
            throw new PirSlotExhaustedException("Could not persist a PIR status slot assignment.");
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public async Task<(int? PreviousSlot, int NewSlot)> RotateSlotAsync(Guid userId, int capacity, CancellationToken ct = default)
    {
        if (_store is null) return RotateSlot(userId, capacity);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(capacity, 0);
        await _writeLock.WaitAsync(ct);
        try
        {
            for (var attempt = 0; attempt < 8; attempt++)
            {
                var persisted = await _store.FindAsync(userId, ct);
                await RefreshIfCacheDiffersAsync(userId, persisted, ct);
                int? prev = persisted?.SlotIndex;
                int next;
                lock (_allocLock) next = PickRandomFreeSlotLocked(capacity, excludeSlot: prev);
                if (await _store.TrySaveAsync(userId, next, prev, ct))
                {
                    lock (_allocLock)
                    {
                        RemoveLocked(userId);
                        SetLocked(userId, next);
                    }
                    return (prev, next);
                }
                await ReloadLockedAsync(ct);
            }
            throw new PirSlotExhaustedException("Could not persist a PIR status slot rotation.");
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public async Task<int?> RemoveUserAsync(Guid userId, CancellationToken ct = default)
    {
        if (_store is null) return RemoveUser(userId);
        await _writeLock.WaitAsync(ct);
        try
        {
            var persisted = await _store.FindAsync(userId, ct);
            await RefreshIfCacheDiffersAsync(userId, persisted, ct);
            await _store.DeleteAsync(userId, ct);
            lock (_allocLock) RemoveLocked(userId);
            return persisted?.SlotIndex;
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public async Task<bool> IsCurrentSlotAsync(Guid userId, int slotIndex, CancellationToken ct = default)
    {
        if (_store is null) return IsCached(userId, slotIndex);
        var persisted = await _store.FindAsync(userId, ct);
        if (persisted is not null && persisted.Value.SlotIndex == slotIndex) return true;

        await _writeLock.WaitAsync(ct);
        try
        {
            var latest = await _store.FindAsync(userId, ct);
            await RefreshIfCacheDiffersAsync(userId, latest, ct);
            return false;
        }
        finally
        {
            _writeLock.Release();
        }
    }

    private bool IsCached(Guid userId, int slotIndex)
    {
        lock (_allocLock)
        {
            return _userToSlot.TryGetValue(userId, out var cached) && cached == slotIndex;
        }
    }

    private async Task RefreshIfCacheDiffersAsync(Guid userId, PirSlotAssignmentRecord? persisted, CancellationToken ct)
    {
        bool differs;
        lock (_allocLock)
        {
            var hasCached = _userToSlot.TryGetValue(userId, out var cached);
            differs = persisted is null
                ? hasCached
                : !hasCached || cached != persisted.Value.SlotIndex;
        }
        if (differs) await ReloadLockedAsync(ct);
    }

    private async Task ReloadLockedAsync(CancellationToken ct)
    {
        var rows = await _store!.LoadAllAsync(ct);
        lock (_allocLock)
        {
            _userToSlot.Clear();
            _slotToUser.Clear();
            foreach (var row in rows) SetLocked(row.UserId, row.SlotIndex);
        }
    }

    private void SetLocked(Guid userId, int slot)
    {
        if (_userToSlot.TryGetValue(userId, out var old) && old != slot)
        {
            _slotToUser.TryRemove(old, out _);
        }
        if (_slotToUser.TryGetValue(slot, out var owner) && owner != userId)
        {
            _userToSlot.TryRemove(owner, out _);
        }
        _userToSlot[userId] = slot;
        _slotToUser[slot] = userId;
    }

    private int? RemoveLocked(Guid userId)
    {
        if (_userToSlot.TryRemove(userId, out var oldSlot))
        {
            _slotToUser.TryRemove(oldSlot, out _);
            return oldSlot;
        }
        return null;
    }

    private int PickRandomFreeSlotLocked(int capacity, int? excludeSlot)
    {
        for (var attempt = 0; attempt < 64; attempt++)
        {
            var candidate = RandomNumberGenerator.GetInt32(capacity);
            if (candidate != excludeSlot && !_slotToUser.ContainsKey(candidate))
            {
                return candidate;
            }
        }
        for (var i = 0; i < capacity; i++)
        {
            if (i != excludeSlot && !_slotToUser.ContainsKey(i))
            {
                return i;
            }
        }
        throw new PirSlotExhaustedException("No free PIR status slots available.");
    }
}
