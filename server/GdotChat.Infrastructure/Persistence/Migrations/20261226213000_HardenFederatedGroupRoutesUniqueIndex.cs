using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations;

/// <inheritdoc />
public partial class _20261226213000_HardenFederatedGroupRoutesUniqueIndex : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // PERF-38: Dedupe federated_group_routes before enforcing unique (GroupId, RemoteUserId, RemoteServerDomain).
        // Keep the active row (LeftAt IS NULL) first, then the latest (JoinedAt DESC, Id DESC).
        migrationBuilder.Sql("""
            DELETE FROM federated_group_routes a
            USING (
                SELECT "Id",
                       ROW_NUMBER() OVER (
                           PARTITION BY "GroupId", "RemoteUserId", "RemoteServerDomain"
                           ORDER BY ("LeftAt" IS NULL) DESC, "JoinedAt" DESC, "Id" DESC
                       ) AS rn
                FROM federated_group_routes
            ) ranked
            WHERE a."Id" = ranked."Id" AND ranked.rn > 1;
            """);

        migrationBuilder.DropIndex(
            name: "IX_federated_group_routes_GroupId",
            table: "federated_group_routes");

        migrationBuilder.DropIndex(
            name: "IX_federated_group_routes_GroupId_RemoteUserId_RemoteServerDomain",
            table: "federated_group_routes");

        migrationBuilder.CreateIndex(
            name: "IX_federated_group_routes_GroupId_RemoteUserId_RemoteServerDomain",
            table: "federated_group_routes",
            columns: new[] { "GroupId", "RemoteUserId", "RemoteServerDomain" },
            unique: true);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropIndex(
            name: "IX_federated_group_routes_GroupId_RemoteUserId_RemoteServerDomain",
            table: "federated_group_routes");

        migrationBuilder.CreateIndex(
            name: "IX_federated_group_routes_GroupId",
            table: "federated_group_routes",
            column: "GroupId");

        migrationBuilder.CreateIndex(
            name: "IX_federated_group_routes_GroupId_RemoteUserId_RemoteServerDomain",
            table: "federated_group_routes",
            columns: new[] { "GroupId", "RemoteUserId", "RemoteServerDomain" });
    }
}
