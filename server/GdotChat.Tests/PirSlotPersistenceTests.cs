using GdotChat.Application.Interfaces;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Infrastructure.Pir;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;
using Xunit;

namespace GdotChat.Tests;

/// <summary>
/// Finding 10: PIR slot assignments (userId -> slotIndex) persist in the server database and survive restarts.
/// Uses an isolated EF Core database per test (no Docker, no shared state).
/// </summary>
public sealed class PirSlotPersistenceTests
{
    private readonly string _dbName = "pir-slots-" + Guid.NewGuid().ToString("N");

    private AppDbContext NewDb() =>
        new(new DbContextOptionsBuilder<AppDbContext>().UseInMemoryDatabase(_dbName).Options);

    private async Task<InMemoryPirSlotRegistry> StartRegistryAsync()
    {
        var registry = new InMemoryPirSlotRegistry(new EfPirSlotAssignmentStore(() => NewDb()));
        await registry.LoadAsync();
        return registry;
    }

    [Fact]
    public async Task Assignment_SurvivesSimulatedRestart()
    {
        var user = Guid.NewGuid();
        var first = await StartRegistryAsync();
        var slot = await first.GetOrAssignSlotAsync(user, 1000);

        var restarted = await StartRegistryAsync();
        Assert.Equal(slot, await restarted.GetOrAssignSlotAsync(user, 1000));

        await using var db = NewDb();
        var row = await db.PirSlotAssignments.SingleAsync(a => a.UserId == user);
        Assert.Equal(slot, row.SlotIndex);
    }

    [Fact]
    public async Task Rotation_IsPersisted_AndOldSlotIsFreed()
    {
        var user = Guid.NewGuid();
        var registry = await StartRegistryAsync();
        var original = await registry.GetOrAssignSlotAsync(user, 1000);
        var (prev, next) = await registry.RotateSlotAsync(user, 1000);
        Assert.Equal(original, prev);
        Assert.NotEqual(original, next);

        var restarted = await StartRegistryAsync();
        Assert.Equal(next, await restarted.GetOrAssignSlotAsync(user, 1000));

        await using var db = NewDb();
        Assert.Equal(next, (await db.PirSlotAssignments.SingleAsync(a => a.UserId == user)).SlotIndex);
        Assert.False(await db.PirSlotAssignments.AnyAsync(a => a.SlotIndex == original));
    }

    [Fact]
    public async Task ConcurrentAssignment_NeverDuplicatesSlots_AcrossRegistryInstances()
    {
        var users = Enumerable.Range(0, 60).Select(_ => Guid.NewGuid()).ToArray();
        var regA = await StartRegistryAsync();
        var regB = await StartRegistryAsync();

        var results = await Task.WhenAll(users.Select((u, i) => Task.Run(() => (i % 2 == 0 ? regA : regB).GetOrAssignSlotAsync(u, 5000))));
        Assert.Equal(results.Length, results.Distinct().Count());

        await using var db = NewDb();
        var rows = await db.PirSlotAssignments.ToListAsync();
        Assert.Equal(users.Length, rows.Count);
        Assert.Equal(rows.Count, rows.Select(r => r.SlotIndex).Distinct().Count());
    }

    [Fact]
    public async Task Delete_FreesSlot_InDatabaseAndAfterRestart()
    {
        var user = Guid.NewGuid();
        var registry = await StartRegistryAsync();
        var slot = await registry.GetOrAssignSlotAsync(user, 1);
        Assert.Equal(0, slot);

        Assert.Equal(slot, await registry.RemoveUserAsync(user));
        await using (var db = NewDb())
        {
            Assert.False(await db.PirSlotAssignments.AnyAsync());
        }

        var restarted = await StartRegistryAsync();
        var other = Guid.NewGuid();
        Assert.Equal(0, await restarted.GetOrAssignSlotAsync(other, 1));
    }

    [Fact]
    public async Task FullTable_StillThrows503Signal_WhenPersisted()
    {
        var registry = await StartRegistryAsync();
        await registry.GetOrAssignSlotAsync(Guid.NewGuid(), 2);
        await registry.GetOrAssignSlotAsync(Guid.NewGuid(), 2);
        await Assert.ThrowsAsync<PirSlotExhaustedException>(() => registry.GetOrAssignSlotAsync(Guid.NewGuid(), 2));
    }

    [Fact]
    public void Model_HasUniqueIndexOnSlotIndex()
    {
        using var db = NewDb();
        var entity = db.Model.FindEntityType(typeof(PirSlotAssignment));
        Assert.NotNull(entity);
        Assert.Contains(entity!.GetIndexes(), i => i.IsUnique && i.Properties.Count == 1 && i.Properties[0].Name == nameof(PirSlotAssignment.SlotIndex));
        Assert.Equal(nameof(PirSlotAssignment.UserId), entity.FindPrimaryKey()!.Properties.Single().Name);
        // No timestamp: it would reveal when the user changed privacy settings or blocked someone.
        Assert.Equal(new[] { "SlotIndex", "UserId" }, entity.GetProperties().Select(pr => pr.Name).OrderBy(n => n).ToArray());
    }

    [Fact]
    public async Task Migration_CreatesOnlyPirSlotTableAndUniqueIndex_WithoutTimestamps()
    {
        var assembly = typeof(AppDbContext).Assembly;
        var migrationType = assembly.GetTypes().Single(t => typeof(Microsoft.EntityFrameworkCore.Migrations.Migration).IsAssignableFrom(t) && t.Name.Contains("AddPirSlotAssignments"));
        var migration = (Microsoft.EntityFrameworkCore.Migrations.Migration)Activator.CreateInstance(migrationType)!;
        var ops = migration.UpOperations;
        Assert.Equal(2, ops.Count);
        var create = Assert.IsType<Microsoft.EntityFrameworkCore.Migrations.Operations.CreateTableOperation>(ops[0]);
        Assert.Equal("pir_slot_assignments", create.Name);
        Assert.Equal(new[] { "SlotIndex", "UserId" }, create.Columns.Select(c => c.Name).OrderBy(n => n).ToArray());
        var index = Assert.IsType<Microsoft.EntityFrameworkCore.Migrations.Operations.CreateIndexOperation>(ops[1]);
        Assert.True(index.IsUnique);
        Assert.Equal(new[] { "SlotIndex" }, index.Columns);
    }

    [Fact]
    public async Task MultiProcess_DeletedAssignment_IsForgottenAndReassigned()
    {
        var processA = await StartRegistryAsync();
        var processB = await StartRegistryAsync();
        var user = Guid.NewGuid();
        await processB.GetOrAssignSlotAsync(user, 2);
        await processA.LoadAsync();
        var freed = await processA.RemoveUserAsync(user);
        Assert.NotNull(freed);

        // Process A gives the freed slot to someone else and also fills the remaining slot.
        var other1 = Guid.NewGuid();
        var other2 = Guid.NewGuid();
        await processA.GetOrAssignSlotAsync(other1, 2);
        await processA.GetOrAssignSlotAsync(other2, 2);

        // Process B must see that the user's assignment is gone and that the table is now full.
        await Assert.ThrowsAsync<PirSlotExhaustedException>(() => processB.GetOrAssignSlotAsync(user, 2));

        await processA.RemoveUserAsync(other1);
        // Process B was full; freeing a slot elsewhere requires B to refresh occupancy after a mismatch.
        var other2Slot = await processA.GetOrAssignSlotAsync(other2, 2);
        var fresh = new InMemoryPirSlotRegistry(new EfPirSlotAssignmentStore(() => NewDb()));
        await fresh.LoadAsync();
        var reassigned = await fresh.GetOrAssignSlotAsync(user, 2);
        Assert.NotEqual(other2Slot, reassigned);
    }
}
