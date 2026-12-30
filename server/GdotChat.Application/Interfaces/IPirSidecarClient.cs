namespace GdotChat.Application.Interfaces;

public sealed record PirSidecarMeta(
    string Mode,
    long NumSlots,
    long ActiveSlots,
    int EntrySize,
    int RingDim,
    long ShardSizeBytes,
    int NumShards,
    long SnapshotEpoch,
    int BoardThreshold,
    string Packing = "c2plus",
    string WSeedHex = "");

public sealed class PirSidecarUnavailableException : Exception
{
    public PirSidecarUnavailableException(string message, Exception? inner = null) : base(message, inner) { }
}

public sealed class PirBoardDisabledException : Exception
{
    public PirBoardDisabledException(string message) : base(message) { }
}

public sealed class PirSessionKeyMissingException : Exception
{
    public PirSessionKeyMissingException(string message) : base(message) { }
}

public interface IPirSidecarClient
{
    Task<PirSidecarMeta> GetMetaAsync(CancellationToken ct = default);
    Task PutSlotAsync(int slotIndex, ReadOnlyMemory<byte> encryptedSlot32, CancellationToken ct = default);
    Task DeleteSlotAsync(int slotIndex, CancellationToken ct = default);
    Task RegisterSessionKeyAsync(string sessionId, ReadOnlyMemory<byte> yBodyBytes, CancellationToken ct = default);
    Task EvictSessionKeyAsync(string sessionId, CancellationToken ct = default);
    /// <summary>Registered-mode home-server query using server-cached session y_body (48 KB/user).</summary>
    Task<byte[]> QueryRegisteredAsync(string sessionId, ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default);
    /// <summary>Stateless-mode query with inline y_body (used by federated S2S proxy; 0 B/user RAM).</summary>
    Task<byte[]> QueryAsync(ReadOnlyMemory<byte> queryBytes, CancellationToken ct = default);
    Task<byte[]> GetBoardAsync(CancellationToken ct = default);
}

public interface IPirSlotRegistry
{
    int GetOrAssignSlot(Guid userId, int capacity);
    (int? PreviousSlot, int NewSlot) RotateSlot(Guid userId, int capacity);
    int? RemoveUser(Guid userId);

    /// <summary>Loads persisted assignments into memory (startup). No-op for memory-only registries.</summary>
    Task LoadAsync(CancellationToken ct = default) => Task.CompletedTask;

    Task<int> GetOrAssignSlotAsync(Guid userId, int capacity, CancellationToken ct = default)
        => Task.FromResult(GetOrAssignSlot(userId, capacity));

    Task<(int? PreviousSlot, int NewSlot)> RotateSlotAsync(Guid userId, int capacity, CancellationToken ct = default)
        => Task.FromResult(RotateSlot(userId, capacity));

    Task<int?> RemoveUserAsync(Guid userId, CancellationToken ct = default)
        => Task.FromResult(RemoveUser(userId));

    /// <summary>Confirms that slotIndex is still assigned to userId immediately before writing slot contents.</summary>
    Task<bool> IsCurrentSlotAsync(Guid userId, int slotIndex, CancellationToken ct = default);
}

public readonly record struct PirSlotAssignmentRecord(Guid UserId, int SlotIndex);

/// <summary>Durable storage for PIR slot assignments (userId -> slotIndex).</summary>
public interface IPirSlotAssignmentStore
{
    Task<IReadOnlyList<PirSlotAssignmentRecord>> LoadAllAsync(CancellationToken ct = default);
    Task<PirSlotAssignmentRecord?> FindAsync(Guid userId, CancellationToken ct = default);
    /// <summary>
    /// Inserts (expectedPreviousSlot null) or moves the user's assignment if it still equals expectedPreviousSlot.
    /// Returns false on a unique-constraint conflict or if the row changed concurrently.
    /// </summary>
    Task<bool> TrySaveAsync(Guid userId, int slotIndex, int? expectedPreviousSlot, CancellationToken ct = default);
    Task DeleteAsync(Guid userId, CancellationToken ct = default);
}

public sealed class PirSlotExhaustedException(string message) : Exception(message);
