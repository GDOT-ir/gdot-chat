using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations
{

/// <inheritdoc />
public partial class AddKtTreeNodes : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.CreateTable(
            name: "kt_tree_nodes",
            columns: table => new
            {
                Level = table.Column<int>(type: "integer", nullable: false),
                NodeIndex = table.Column<long>(type: "bigint", nullable: false),
                Hash = table.Column<byte[]>(type: "bytea", maxLength: 32, nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_kt_tree_nodes", x => new { x.Level, x.NodeIndex });
            });

        // PERF-11: complete subtree hashes are immutable, like the rest of the KT log.
        migrationBuilder.Sql("""
            CREATE TRIGGER kt_tree_nodes_append_only
                BEFORE UPDATE OR DELETE ON kt_tree_nodes
                FOR EACH ROW EXECUTE FUNCTION gdot_reject_append_only_change();
            """);
        migrationBuilder.Sql("""
            CREATE TRIGGER kt_tree_nodes_no_truncate
                BEFORE TRUNCATE ON kt_tree_nodes
                FOR EACH STATEMENT EXECUTE FUNCTION gdot_reject_append_only_change();
            """);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql("DROP TRIGGER IF EXISTS kt_tree_nodes_append_only ON kt_tree_nodes;");
        migrationBuilder.Sql("DROP TRIGGER IF EXISTS kt_tree_nodes_no_truncate ON kt_tree_nodes;");
        migrationBuilder.DropTable(
            name: "kt_tree_nodes");
    }
}
}
