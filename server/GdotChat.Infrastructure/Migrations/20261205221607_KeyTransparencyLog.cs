using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class KeyTransparencyLog : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "kt_leaves",
                columns: table => new
                {
                    LeafIndex = table.Column<long>(type: "bigint", nullable: false),
                    UserId = table.Column<Guid>(type: "uuid", nullable: false),
                    ListVersion = table.Column<long>(type: "bigint", nullable: false),
                    ListHash = table.Column<byte[]>(type: "bytea", maxLength: 32, nullable: false),
                    IssuedAtMs = table.Column<long>(type: "bigint", nullable: false),
                    LeafHash = table.Column<byte[]>(type: "bytea", maxLength: 32, nullable: false),
                    CreatedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_kt_leaves", x => x.LeafIndex);
                });

            migrationBuilder.CreateTable(
                name: "kt_tree_heads",
                columns: table => new
                {
                    TreeSize = table.Column<long>(type: "bigint", nullable: false),
                    RootHash = table.Column<byte[]>(type: "bytea", maxLength: 32, nullable: false),
                    IssuedAtMs = table.Column<long>(type: "bigint", nullable: false),
                    Signature = table.Column<byte[]>(type: "bytea", maxLength: 64, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_kt_tree_heads", x => x.TreeSize);
                });

            migrationBuilder.CreateIndex(
                name: "IX_kt_leaves_UserId_ListVersion",
                table: "kt_leaves",
                columns: new[] { "UserId", "ListVersion" },
                unique: true);

            // The log is append-only (function from migration IdentityHierarchy).
            foreach (var table in new[] { "kt_leaves", "kt_tree_heads" })
            {
                migrationBuilder.Sql($"""
                    CREATE TRIGGER {table}_append_only
                        BEFORE UPDATE OR DELETE ON {table}
                        FOR EACH ROW EXECUTE FUNCTION gdot_reject_append_only_change();
                    """);
                migrationBuilder.Sql($"""
                    CREATE TRIGGER {table}_no_truncate
                        BEFORE TRUNCATE ON {table}
                        FOR EACH STATEMENT EXECUTE FUNCTION gdot_reject_append_only_change();
                    """);
            }
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "kt_leaves");

            migrationBuilder.DropTable(
                name: "kt_tree_heads");
        }
    }
}
