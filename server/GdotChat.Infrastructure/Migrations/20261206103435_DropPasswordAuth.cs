using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class DropPasswordAuth : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // Phase 1 step 11 cutover (plan option A): password accounts (no MIK) are wiped with
            // everything that points at them; MIK accounts are untouched. Logged-out MIK devices
            // (IsActive = false while still Active/Pending) become State = LoggedOut (5).
            migrationBuilder.Sql("""
                UPDATE devices SET "State" = 5 WHERE "IsActive" = false AND "State" IN (1, 2);

                CREATE TEMP TABLE _legacy_users ON COMMIT DROP AS
                    SELECT "Id" FROM users WHERE "MasterIdentityKey" IS NULL;
                CREATE TEMP TABLE _legacy_devices ON COMMIT DROP AS
                    SELECT "Id" FROM devices WHERE "UserId" IN (SELECT "Id" FROM _legacy_users);
                CREATE TEMP TABLE _legacy_groups ON COMMIT DROP AS
                    SELECT "Id" FROM chat_groups WHERE "CreatedByUserId" IN (SELECT "Id" FROM _legacy_users);

                DELETE FROM message_envelopes
                    WHERE "SenderDeviceId" IN (SELECT "Id" FROM _legacy_devices)
                       OR "RecipientDeviceId" IN (SELECT "Id" FROM _legacy_devices)
                       OR "GroupId" IN (SELECT "Id" FROM _legacy_groups);
                DELETE FROM attachments
                    WHERE "SenderDeviceId" IN (SELECT "Id" FROM _legacy_devices)
                       OR "RecipientDeviceId" IN (SELECT "Id" FROM _legacy_devices)
                       OR "GroupId" IN (SELECT "Id" FROM _legacy_groups);
                DELETE FROM group_members
                    WHERE "UserId" IN (SELECT "Id" FROM _legacy_users)
                       OR "GroupId" IN (SELECT "Id" FROM _legacy_groups);
                DELETE FROM chat_groups WHERE "Id" IN (SELECT "Id" FROM _legacy_groups);
                DELETE FROM users WHERE "Id" IN (SELECT "Id" FROM _legacy_users);
                """);

            migrationBuilder.DropTable(
                name: "device_link_tokens");

            migrationBuilder.DropColumn(
                name: "PasswordHash",
                table: "users");

            migrationBuilder.DropColumn(
                name: "IsActive",
                table: "devices");

            migrationBuilder.CreateIndex(
                name: "IX_users_MasterIdentityKey",
                table: "users",
                column: "MasterIdentityKey",
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_users_MasterIdentityKey",
                table: "users");

            migrationBuilder.AddColumn<string>(
                name: "PasswordHash",
                table: "users",
                type: "character varying(255)",
                maxLength: 255,
                nullable: true);

            migrationBuilder.AddColumn<bool>(
                name: "IsActive",
                table: "devices",
                type: "boolean",
                nullable: false,
                defaultValue: false);

            migrationBuilder.CreateTable(
                name: "device_link_tokens",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    CreatedByDeviceId = table.Column<Guid>(type: "uuid", nullable: false),
                    UserId = table.Column<Guid>(type: "uuid", nullable: false),
                    ConsumedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    CreatedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    ExpiresAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    TokenHash = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_device_link_tokens", x => x.Id);
                    table.ForeignKey(
                        name: "FK_device_link_tokens_devices_CreatedByDeviceId",
                        column: x => x.CreatedByDeviceId,
                        principalTable: "devices",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "FK_device_link_tokens_users_UserId",
                        column: x => x.UserId,
                        principalTable: "users",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_device_link_tokens_CreatedByDeviceId",
                table: "device_link_tokens",
                column: "CreatedByDeviceId");

            migrationBuilder.CreateIndex(
                name: "IX_device_link_tokens_TokenHash",
                table: "device_link_tokens",
                column: "TokenHash",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_device_link_tokens_UserId_ExpiresAt",
                table: "device_link_tokens",
                columns: new[] { "UserId", "ExpiresAt" });
        }
    }
}
