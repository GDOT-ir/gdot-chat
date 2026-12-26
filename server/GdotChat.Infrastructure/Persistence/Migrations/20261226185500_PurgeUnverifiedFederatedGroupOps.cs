using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations;

/// <inheritdoc />
public partial class _20261226185500_PurgeUnverifiedFederatedGroupOps : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // SEC-73: One-time migration-privilege cleanup of previously stored unverified federated
        // group_membership_ops rows (app is unreleased with no production data). Runs inside the EF
        // migration transaction so the SEC-67 append-only trigger is guaranteed to remain enabled.
        migrationBuilder.Sql("""
            ALTER TABLE group_membership_ops DISABLE TRIGGER group_membership_ops_append_only;
            DELETE FROM group_membership_ops
            WHERE "GroupId" IN (SELECT DISTINCT "GroupId" FROM federated_group_routes);
            ALTER TABLE group_membership_ops ENABLE TRIGGER group_membership_ops_append_only;
            """);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        // Intentional no-op: unverified legacy federated ops are not restored.
    }
}
