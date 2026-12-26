using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations;

/// <inheritdoc />
public partial class _20261226113000_ClearChatGroupEncryptedMetadata : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // SEC-71: wipe any legacy plaintext group metadata stored before E2EE group_metadata.
        // Unreleased app — no backward compatibility required.
        migrationBuilder.Sql("UPDATE chat_groups SET \"EncryptedMetadata\" = NULL WHERE \"EncryptedMetadata\" IS NOT NULL;");
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        // Intentionally irreversible: plaintext group metadata is no longer permitted.
    }
}
