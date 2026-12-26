using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Scope B: verifies the written SEC-22 rationale for all 6 retained columns in
/// AccountDeletionCoverageTests against the real PostgreSQL schema (triggers and FK rules).
/// </summary>
public sealed class AccountDeletionSec22VerificationTests : IClassFixture<GdotChatWebApplicationFactory>
{
    private readonly GdotChatWebApplicationFactory _factory;

    public AccountDeletionSec22VerificationTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private static async Task<HashSet<string>> GetAppendOnlyTablesAsync(AppDbContext db)
    {
        var tables = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var conn = db.Database.GetDbConnection();
        var opened = conn.State != System.Data.ConnectionState.Open;
        if (opened) await conn.OpenAsync();
        try
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                SELECT DISTINCT c.relname
                FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_proc p ON p.oid = t.tgfoid
                WHERE NOT t.tgisinternal
                  AND p.proname = 'gdot_reject_append_only_change'
                """;
            await using var reader = await cmd.ExecuteReaderAsync();
            while (await reader.ReadAsync())
                tables.Add(reader.GetString(0));
        }
        finally
        {
            if (opened) await conn.CloseAsync();
        }
        return tables;
    }

    private static async Task<string?> GetFkDeleteRuleAsync(AppDbContext db, string tableName, string columnName)
    {
        var conn = db.Database.GetDbConnection();
        var opened = conn.State != System.Data.ConnectionState.Open;
        if (opened) await conn.OpenAsync();
        try
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                SELECT rc.delete_rule
                FROM information_schema.key_column_usage kcu
                JOIN information_schema.referential_constraints rc
                  ON rc.constraint_name = kcu.constraint_name
                 AND rc.constraint_schema = kcu.constraint_schema
                WHERE kcu.table_schema = 'public'
                  AND lower(kcu.table_name) = lower(@tbl)
                  AND lower(kcu.column_name) = lower(@col)
                LIMIT 1
                """;
            var p1 = cmd.CreateParameter(); p1.ParameterName = "@tbl"; p1.Value = tableName; cmd.Parameters.Add(p1);
            var p2 = cmd.CreateParameter(); p2.ParameterName = "@col"; p2.Value = columnName; cmd.Parameters.Add(p2);
            return await cmd.ExecuteScalarAsync() as string;
        }
        finally
        {
            if (opened) await conn.CloseAsync();
        }
    }

    [Fact]
    public async Task RealPostgres_Sec22RetainedColumns_HaveAppendOnlyTriggerOrRestrictTombstoneFk()
    {
        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        var model = db.Model;
        string TableOf(string clrName) => model.GetEntityTypes()
            .Single(e => e.ClrType.Name == clrName).GetTableName()!;
        string ColOf(string clrName, string propName) => model.GetEntityTypes()
            .Single(e => e.ClrType.Name == clrName).FindProperty(propName)!.GetColumnName();

        var triggerTables = await GetAppendOnlyTablesAsync(db);
        var failures = new List<string>();

        // 1. KtLeaf.UserId — reason claims append-only DB trigger.
        var ktTable = TableOf("KtLeaf");
        if (!triggerTables.Contains(ktTable))
            failures.Add($"KtLeaf.UserId ({ktTable}): missing gdot_reject_append_only_change DB trigger.");

        // 2. StoredDeviceList.UserId — reason claims append-only DB trigger.
        var sdlTable = TableOf("StoredDeviceList");
        if (!triggerTables.Contains(sdlTable))
            failures.Add($"StoredDeviceList.UserId ({sdlTable}): missing gdot_reject_append_only_change DB trigger.");

        // 3 & 4. GroupMembershipOpRecord.SignerUserId / SignerDeviceId — reason claims append-only op chain.
        var gmoTable = TableOf("GroupMembershipOpRecord");
        if (!triggerTables.Contains(gmoTable))
            failures.Add($"GroupMembershipOpRecord.SignerUserId & SignerDeviceId ({gmoTable}): NO gdot_reject_append_only_change DB trigger exists on {gmoTable} (reason says append-only signed group membership op chain).");

        // 5. ChatGroup.CreatedByUserId — reason claims Restrict FK to tombstoned User row.
        var cgTable = TableOf("ChatGroup");
        var cgCol = ColOf("ChatGroup", "CreatedByUserId");
        var cgRule = await GetFkDeleteRuleAsync(db, cgTable, cgCol);
        if (cgRule is not ("RESTRICT" or "NO ACTION"))
            failures.Add($"ChatGroup.CreatedByUserId ({cgTable}.{cgCol}): FK delete_rule='{cgRule ?? "NONE"}' (expected RESTRICT/NO ACTION).");

        // 6. Attachment.RecipientUserId — reason claims Restrict FK to tombstoned User row.
        var attTable = TableOf("Attachment");
        var attCol = ColOf("Attachment", "RecipientUserId");
        var attRule = await GetFkDeleteRuleAsync(db, attTable, attCol);
        if (attRule is not ("RESTRICT" or "NO ACTION"))
            failures.Add($"Attachment.RecipientUserId ({attTable}.{attCol}): FK delete_rule='{attRule ?? "NONE"}' (expected RESTRICT/NO ACTION).");

        Assert.True(failures.Count == 0,
            "SEC-22 rationale verification failures against real Postgres:\n" + string.Join("\n", failures));
    }
}

