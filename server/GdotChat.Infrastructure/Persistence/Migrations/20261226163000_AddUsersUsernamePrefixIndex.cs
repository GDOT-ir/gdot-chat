using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations;

/// <inheritdoc />
public partial class _20261226163000_AddUsersUsernamePrefixIndex : Migration
{
    public const string IndexName = "ix_users_username_prefix_active";

    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // PERF-34: partial B-tree index with text_pattern_ops so prefix LIKE searches
        // (UserService.SearchByUsernameAsync: !IsDeleted && Username.StartsWith(q))
        // can use an index scan regardless of database collation.
        migrationBuilder.Sql(
            "CREATE INDEX IF NOT EXISTS ix_users_username_prefix_active " +
            "ON users (\"Username\" text_pattern_ops) WHERE \"IsDeleted\" = false;");
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql("DROP INDEX IF EXISTS ix_users_username_prefix_active;");
    }
}
