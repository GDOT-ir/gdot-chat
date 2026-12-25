using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations;

/// <inheritdoc />
public partial class _20261225190558_HardenRefreshTokenIndexes : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // PERF-21: fail safely with a clear error before touching any index if duplicate
        // TokenHash values exist in refresh_tokens.
        migrationBuilder.Sql("""
            DO $$
            DECLARE
                dup_count bigint;
            BEGIN
                SELECT count(*) INTO dup_count
                FROM (
                    SELECT "TokenHash"
                    FROM refresh_tokens
                    GROUP BY "TokenHash"
                    HAVING count(*) > 1
                ) d;
                IF dup_count > 0 THEN
                    RAISE EXCEPTION 'PERF-21 migration aborted: found % duplicate TokenHash value(s) in refresh_tokens. Deduplicate before retrying.', dup_count;
                END IF;
            END $$;
            """);

        migrationBuilder.DropIndex(
            name: "IX_refresh_tokens_TokenHash",
            table: "refresh_tokens");

        migrationBuilder.CreateIndex(
            name: "IX_refresh_tokens_DeviceId_Active",
            table: "refresh_tokens",
            column: "DeviceId",
            filter: "\"RevokedAt\" IS NULL");

        migrationBuilder.CreateIndex(
            name: "IX_refresh_tokens_TokenHash",
            table: "refresh_tokens",
            column: "TokenHash",
            unique: true);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropIndex(
            name: "IX_refresh_tokens_DeviceId_Active",
            table: "refresh_tokens");

        migrationBuilder.DropIndex(
            name: "IX_refresh_tokens_TokenHash",
            table: "refresh_tokens");

        migrationBuilder.CreateIndex(
            name: "IX_refresh_tokens_TokenHash",
            table: "refresh_tokens",
            column: "TokenHash");
    }
}
