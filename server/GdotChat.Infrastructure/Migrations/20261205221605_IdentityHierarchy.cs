using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class IdentityHierarchy : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AlterColumn<string>(
                name: "PasswordHash",
                table: "users",
                type: "character varying(255)",
                maxLength: 255,
                nullable: true,
                oldClrType: typeof(string),
                oldType: "character varying(255)",
                oldMaxLength: 255);

            migrationBuilder.AddColumn<long>(
                name: "CurrentDeviceListVersion",
                table: "users",
                type: "bigint",
                nullable: false,
                defaultValue: 0L);

            migrationBuilder.AddColumn<byte[]>(
                name: "MasterIdentityKey",
                table: "users",
                type: "bytea",
                maxLength: 32,
                nullable: true);

            migrationBuilder.AddColumn<byte[]>(
                name: "UserSigningKey",
                table: "users",
                type: "bytea",
                maxLength: 32,
                nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "ActivatesAt",
                table: "devices",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.AddColumn<long>(
                name: "AddedInVersion",
                table: "devices",
                type: "bigint",
                nullable: true);

            migrationBuilder.AddColumn<byte[]>(
                name: "DskPublic",
                table: "devices",
                type: "bytea",
                maxLength: 65,
                nullable: true);

            migrationBuilder.AddColumn<short>(
                name: "HardwareLevel",
                table: "devices",
                type: "smallint",
                nullable: true);

            migrationBuilder.AddColumn<short>(
                name: "State",
                table: "devices",
                type: "smallint",
                nullable: false,
                defaultValue: (short)2);

            migrationBuilder.CreateTable(
                name: "device_lists",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    UserId = table.Column<Guid>(type: "uuid", nullable: false),
                    Version = table.Column<long>(type: "bigint", nullable: false),
                    PrevHash = table.Column<byte[]>(type: "bytea", maxLength: 32, nullable: false),
                    ListHash = table.Column<byte[]>(type: "bytea", maxLength: 32, nullable: false),
                    Body = table.Column<byte[]>(type: "bytea", nullable: false),
                    SignerKind = table.Column<short>(type: "smallint", nullable: false),
                    SignedEnvelope = table.Column<byte[]>(type: "bytea", nullable: false),
                    IssuedAtMs = table.Column<long>(type: "bigint", nullable: false),
                    CreatedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_device_lists", x => x.Id);
                    table.ForeignKey(
                        name: "FK_device_lists_users_UserId",
                        column: x => x.UserId,
                        principalTable: "users",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "IX_device_lists_UserId_Version",
                table: "device_lists",
                columns: new[] { "UserId", "Version" },
                unique: true);

            // Append-only history (Phase 1 step 4): rows are only ever INSERTed. The function is
            // shared with the key-transparency tables (migration KeyTransparencyLog).
            migrationBuilder.Sql("""
                CREATE OR REPLACE FUNCTION gdot_reject_append_only_change() RETURNS trigger
                LANGUAGE plpgsql AS $$
                BEGIN
                    RAISE EXCEPTION 'table % is append-only (% rejected)', TG_TABLE_NAME, TG_OP
                        USING ERRCODE = 'P0001';
                END;
                $$;
                """);
            migrationBuilder.Sql("""
                CREATE TRIGGER device_lists_append_only
                    BEFORE UPDATE OR DELETE ON device_lists
                    FOR EACH ROW EXECUTE FUNCTION gdot_reject_append_only_change();
                """);
            migrationBuilder.Sql("""
                CREATE TRIGGER device_lists_no_truncate
                    BEFORE TRUNCATE ON device_lists
                    FOR EACH STATEMENT EXECUTE FUNCTION gdot_reject_append_only_change();
                """);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            // DROP TABLE removes the triggers with it (DROP is not DELETE).
            migrationBuilder.DropTable(
                name: "device_lists");
            migrationBuilder.Sql("DROP FUNCTION IF EXISTS gdot_reject_append_only_change();");

            migrationBuilder.DropColumn(
                name: "CurrentDeviceListVersion",
                table: "users");

            migrationBuilder.DropColumn(
                name: "MasterIdentityKey",
                table: "users");

            migrationBuilder.DropColumn(
                name: "UserSigningKey",
                table: "users");

            migrationBuilder.DropColumn(
                name: "ActivatesAt",
                table: "devices");

            migrationBuilder.DropColumn(
                name: "AddedInVersion",
                table: "devices");

            migrationBuilder.DropColumn(
                name: "DskPublic",
                table: "devices");

            migrationBuilder.DropColumn(
                name: "HardwareLevel",
                table: "devices");

            migrationBuilder.DropColumn(
                name: "State",
                table: "devices");

            // Password-less (MIK) accounts get an unusable hash so the column can be NOT NULL again.
            migrationBuilder.Sql("""UPDATE users SET "PasswordHash" = '!' WHERE "PasswordHash" IS NULL;""");
            migrationBuilder.AlterColumn<string>(
                name: "PasswordHash",
                table: "users",
                type: "character varying(255)",
                maxLength: 255,
                nullable: false,
                defaultValue: "",
                oldClrType: typeof(string),
                oldType: "character varying(255)",
                oldMaxLength: 255,
                oldNullable: true);
        }
    }
}
