using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations;

/// <inheritdoc />
public partial class _20261226213500_HardenGroupMembersActiveUniqueIndex : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // PERF-39: Dedupe active group_members rows (LeftAt IS NULL) before enforcing partial unique
        // (GroupId, UserId) WHERE "LeftAt" IS NULL. Preserves historical left rows and keeps the latest active row.
        migrationBuilder.Sql("""
            DELETE FROM group_members a
            USING (
                SELECT "Id",
                       ROW_NUMBER() OVER (
                           PARTITION BY "GroupId", "UserId"
                           ORDER BY "JoinedAt" DESC, "Id" DESC
                       ) AS rn
                FROM group_members
                WHERE "LeftAt" IS NULL
            ) ranked
            WHERE a."Id" = ranked."Id" AND ranked.rn > 1;
            """);

        migrationBuilder.DropIndex(
            name: "IX_group_members_GroupId_UserId",
            table: "group_members");

        migrationBuilder.CreateIndex(
            name: "IX_group_members_GroupId_UserId",
            table: "group_members",
            columns: new[] { "GroupId", "UserId" },
            unique: true,
            filter: "\"LeftAt\" IS NULL");
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropIndex(
            name: "IX_group_members_GroupId_UserId",
            table: "group_members");

        migrationBuilder.CreateIndex(
            name: "IX_group_members_GroupId_UserId",
            table: "group_members",
            columns: new[] { "GroupId", "UserId" });
    }
}
