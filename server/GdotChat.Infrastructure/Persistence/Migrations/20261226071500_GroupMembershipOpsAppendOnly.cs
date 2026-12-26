using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations;

/// <inheritdoc />
public partial class _20261226071500_GroupMembershipOpsAppendOnly : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // SEC-67: group_membership_ops stores the signed, hash-chained group membership history.
        // No production code updates or deletes rows in group_membership_ops or deletes chat_groups.
        // Reuse gdot_reject_append_only_change() (same trigger used by device_lists, kt_leaves, and
        // kt_tree_nodes) to reject all UPDATE, DELETE, and TRUNCATE operations at the database layer.
        migrationBuilder.Sql("""
            CREATE TRIGGER group_membership_ops_append_only
                BEFORE UPDATE OR DELETE ON group_membership_ops
                FOR EACH ROW EXECUTE FUNCTION gdot_reject_append_only_change();
            """);
        migrationBuilder.Sql("""
            CREATE TRIGGER group_membership_ops_no_truncate
                BEFORE TRUNCATE ON group_membership_ops
                FOR EACH STATEMENT EXECUTE FUNCTION gdot_reject_append_only_change();
            """);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql("DROP TRIGGER IF EXISTS group_membership_ops_append_only ON group_membership_ops;");
        migrationBuilder.Sql("DROP TRIGGER IF EXISTS group_membership_ops_no_truncate ON group_membership_ops;");
    }
}
