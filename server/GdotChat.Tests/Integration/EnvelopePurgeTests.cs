using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class EnvelopePurgeTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public EnvelopePurgeTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task PurgeExpiredAsync_RemovesExpiredEnvelopes()
    {
        var sender = await _factory.CreateClient().RegisterAsync();
        var recipient = await _factory.CreateClient().RegisterAsync();

        Guid envelopeId;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            envelopeId = Guid.NewGuid();
            db.Set<MessageEnvelope>().Add(new MessageEnvelope
            {
                Id = envelopeId,
                SenderDeviceId = sender.DeviceId,
                RecipientDeviceId = recipient.DeviceId,
                MessageType = 3,
                Ciphertext = [1, 2, 3],
                CreatedAt = DateTimeOffset.UtcNow.AddDays(-8),
                ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-1),
            });
            await db.SaveChangesAsync();
        }

        await using var purgeScope = _factory.Services.CreateAsyncScope();
        var relay = purgeScope.ServiceProvider.GetRequiredService<IMessageRelayService>();
        var removed = await relay.PurgeExpiredAsync();

        Assert.True(removed >= 1);

        await using var verifyScope = _factory.Services.CreateAsyncScope();
        var verifyDb = verifyScope.ServiceProvider.GetRequiredService<DbContext>();
        Assert.False(await verifyDb.Set<MessageEnvelope>().AnyAsync(e => e.Id == envelopeId));
    }

    [Fact]
    public async Task PurgeExpiredAsync_DeletesInMultipleBatches_AndPreservesUnexpired()
    {
        var (senderId, recipientId) = await RegisterPairAsync();
        var expired = new List<Guid>();
        var live = new List<Guid>();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            for (var i = 0; i < 8; i++)
            {
                // Mix of tiny and max-size (64 KiB) ciphertexts.
                var size = i % 2 == 0 ? 64 * 1024 : 16;
                expired.Add(Seed(db, senderId, recipientId, DateTimeOffset.UtcNow.AddMinutes(-(i + 1)), size));
            }
            for (var i = 0; i < 3; i++)
                live.Add(Seed(db, senderId, recipientId, DateTimeOffset.UtcNow.AddDays(i + 1), 64 * 1024));
            await db.SaveChangesAsync();
        }

        var sql = new List<string>();
        await using var purgeScope = _factory.Services.CreateAsyncScope();
        await using var purgeDb = CreateLoggingContext(purgeScope, sql);
        var relay = CreateRelay(purgeScope, purgeDb, batchSize: 3);

        var removed = await relay.PurgeExpiredAsync();

        Assert.True(removed >= 8, $"expected at least 8 deleted, got {removed}");
        var deletes = sql.Where(s => s.Contains("DELETE FROM message_envelopes", StringComparison.Ordinal)).ToList();
        Assert.True(deletes.Count >= 3, $"expected >= 3 batched DELETE statements, got {deletes.Count}");
        Assert.All(deletes, d =>
        {
            Assert.Contains("ORDER BY", d, StringComparison.Ordinal);
            Assert.Contains("LIMIT", d, StringComparison.Ordinal);
            Assert.Contains("\"ExpiresAt\" <", d, StringComparison.Ordinal);
        });
        // Nothing was SELECTed into .NET: the only statements are the DELETEs.
        Assert.DoesNotContain(sql, s => s.TrimStart().StartsWith("SELECT", StringComparison.OrdinalIgnoreCase));

        await using var verifyScope = _factory.Services.CreateAsyncScope();
        var verifyDb = verifyScope.ServiceProvider.GetRequiredService<DbContext>();
        Assert.False(await verifyDb.Set<MessageEnvelope>().AnyAsync(e => expired.Contains(e.Id)));
        Assert.Equal(3, await verifyDb.Set<MessageEnvelope>().CountAsync(e => live.Contains(e.Id)));
    }

    [Fact]
    public async Task PurgeExpiredAsync_NeverDeletesUnexpiredEnvelopes()
    {
        var (senderId, recipientId) = await RegisterPairAsync();
        var live = new List<Guid>();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            live.Add(Seed(db, senderId, recipientId, DateTimeOffset.UtcNow.AddSeconds(30), 32));
            live.Add(Seed(db, senderId, recipientId, DateTimeOffset.UtcNow.AddDays(7), 32));
            await db.SaveChangesAsync();
        }

        await using (var purgeScope = _factory.Services.CreateAsyncScope())
        {
            var relay = CreateRelay(purgeScope, purgeScope.ServiceProvider.GetRequiredService<DbContext>(), batchSize: 1);
            await relay.PurgeExpiredAsync();
            // Second run right after: no expired rows left at all.
            Assert.Equal(0, await relay.PurgeExpiredAsync());
        }

        await using var verifyScope = _factory.Services.CreateAsyncScope();
        var verifyDb = verifyScope.ServiceProvider.GetRequiredService<DbContext>();
        Assert.Equal(2, await verifyDb.Set<MessageEnvelope>().CountAsync(e => live.Contains(e.Id)));
    }

    [Fact]
    public async Task ExpiresAtIndex_ExistsInPostgres()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DbContext>();
        var defs = await db.Database
            .SqlQueryRaw<string>("SELECT indexdef AS \"Value\" FROM pg_indexes WHERE tablename = 'message_envelopes' AND indexname = 'IX_message_envelopes_ExpiresAt'")
            .ToListAsync();
        var def = Assert.Single(defs);
        Assert.Contains("btree", def, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("\"ExpiresAt\"", def, StringComparison.Ordinal);
        Assert.Empty(await db.Database.GetPendingMigrationsAsync());
    }

    [Fact]
    public async Task PurgeExpiredAsync_DoesNotTrackAnyEntities()
    {
        var (senderId, recipientId) = await RegisterPairAsync();
        Guid id;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            id = Seed(db, senderId, recipientId, DateTimeOffset.UtcNow.AddMinutes(-5), 64 * 1024);
            await db.SaveChangesAsync();
        }

        await using var purgeScope = _factory.Services.CreateAsyncScope();
        var purgeDb = purgeScope.ServiceProvider.GetRequiredService<DbContext>();
        var relay = CreateRelay(purgeScope, purgeDb, batchSize: 2);
        var removed = await relay.PurgeExpiredAsync();

        Assert.True(removed >= 1);
        Assert.Empty(purgeDb.ChangeTracker.Entries<MessageEnvelope>());
        Assert.Empty(purgeDb.ChangeTracker.Entries());

        await using var verifyScope = _factory.Services.CreateAsyncScope();
        Assert.False(await verifyScope.ServiceProvider.GetRequiredService<DbContext>()
            .Set<MessageEnvelope>().AnyAsync(e => e.Id == id));
    }

    [Fact]
    public async Task PurgeExpiredAsync_CancelledToken_ThrowsAndDeletesNothing()
    {
        var (senderId, recipientId) = await RegisterPairAsync();
        Guid id;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            id = Seed(db, senderId, recipientId, DateTimeOffset.UtcNow.AddMinutes(-5), 32);
            await db.SaveChangesAsync();
        }

        await using (var purgeScope = _factory.Services.CreateAsyncScope())
        {
            var relay = CreateRelay(purgeScope, purgeScope.ServiceProvider.GetRequiredService<DbContext>(), batchSize: 10);
            using var cts = new CancellationTokenSource();
            cts.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => relay.PurgeExpiredAsync(cts.Token));
        }

        await using var verifyScope = _factory.Services.CreateAsyncScope();
        var verifyDb = verifyScope.ServiceProvider.GetRequiredService<DbContext>();
        Assert.True(await verifyDb.Set<MessageEnvelope>().AnyAsync(e => e.Id == id));
        verifyDb.Set<MessageEnvelope>().RemoveRange(verifyDb.Set<MessageEnvelope>().Where(e => e.Id == id));
        await verifyDb.SaveChangesAsync();
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-5)]
    public async Task PurgeExpiredAsync_NonPositiveBatchSize_FallsBackAndStillPurges(int batchSize)
    {
        var (senderId, recipientId) = await RegisterPairAsync();
        Guid id;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<DbContext>();
            id = Seed(db, senderId, recipientId, DateTimeOffset.UtcNow.AddMinutes(-5), 32);
            await db.SaveChangesAsync();
        }

        await using var purgeScope = _factory.Services.CreateAsyncScope();
        var relay = CreateRelay(purgeScope, purgeScope.ServiceProvider.GetRequiredService<DbContext>(), batchSize);
        Assert.True(await relay.PurgeExpiredAsync() >= 1);

        await using var verifyScope = _factory.Services.CreateAsyncScope();
        Assert.False(await verifyScope.ServiceProvider.GetRequiredService<DbContext>()
            .Set<MessageEnvelope>().AnyAsync(e => e.Id == id));
    }

    private async Task<(Guid Sender, Guid Recipient)> RegisterPairAsync()
    {
        var sender = await _factory.CreateClient().RegisterAsync();
        var recipient = await _factory.CreateClient().RegisterAsync();
        return (sender.DeviceId, recipient.DeviceId);
    }

    private static Guid Seed(DbContext db, Guid senderId, Guid recipientId, DateTimeOffset expiresAt, int size)
    {
        var id = Guid.NewGuid();
        var ciphertext = new byte[size];
        Random.Shared.NextBytes(ciphertext);
        db.Set<MessageEnvelope>().Add(new MessageEnvelope
        {
            Id = id,
            SenderDeviceId = senderId,
            RecipientDeviceId = recipientId,
            MessageType = 3,
            Ciphertext = ciphertext,
            CreatedAt = expiresAt.AddDays(-7),
            ExpiresAt = expiresAt,
        });
        return id;
    }

    private static AppDbContext CreateLoggingContext(AsyncServiceScope scope, List<string> sql)
    {
        var baseOptions = scope.ServiceProvider.GetRequiredService<DbContextOptions<AppDbContext>>();
        var options = new DbContextOptionsBuilder<AppDbContext>(baseOptions)
            .LogTo(msg => { lock (sql) sql.Add(ExtractSql(msg)); },
                [Microsoft.EntityFrameworkCore.Diagnostics.RelationalEventId.CommandExecuted],
                LogLevel.Information)
            .Options;
        return new AppDbContext(options);
    }

    private static string ExtractSql(string msg)
    {
        var idx = msg.IndexOf(']', msg.IndexOf("CommandType", StringComparison.Ordinal));
        return idx >= 0 ? msg[(idx + 1)..].Trim() : msg;
    }

    private static MessageRelayService CreateRelay(AsyncServiceScope scope, DbContext db, int batchSize)
    {
        var sp = scope.ServiceProvider;
        var relayOptions = sp.GetRequiredService<IOptions<RelayOptions>>().Value;
        var opts = Options.Create(new RelayOptions
        {
            EnvelopeTtlDays = relayOptions.EnvelopeTtlDays,
            MaxCiphertextBytes = relayOptions.MaxCiphertextBytes,
            PreKeyLowThreshold = relayOptions.PreKeyLowThreshold,
            PurgeBatchSize = batchSize,
        });
        return new MessageRelayService(
            db,
            sp.GetRequiredService<IMessageNotifier>(),
            sp.GetRequiredService<IEnvelopeNotifyQueue>(),
            opts,
            NullLogger<MessageRelayService>.Instance);
    }
}
