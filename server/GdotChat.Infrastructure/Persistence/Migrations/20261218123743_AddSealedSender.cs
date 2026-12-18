using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddSealedSender : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AlterColumn<Guid>(
                name: "SenderDeviceId",
                table: "message_envelopes",
                type: "uuid",
                nullable: true,
                oldClrType: typeof(Guid),
                oldType: "uuid");

            migrationBuilder.AddColumn<bool>(
                name: "Sealed",
                table: "message_envelopes",
                type: "boolean",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<bool>(
                name: "AllowUnidentifiedFromAnyone",
                table: "devices",
                type: "boolean",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<byte[]>(
                name: "DeliveryAccessKeyHash",
                table: "devices",
                type: "bytea",
                nullable: true);

            migrationBuilder.AddColumn<bool>(
                name: "SealedSenderSupported",
                table: "devices",
                type: "boolean",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<byte[]>(
                name: "DeliveryAccessKeyHash",
                table: "chat_groups",
                type: "bytea",
                nullable: true);

            migrationBuilder.AlterColumn<Guid>(
                name: "SenderDeviceId",
                table: "attachments",
                type: "uuid",
                nullable: true,
                oldClrType: typeof(Guid),
                oldType: "uuid");

            migrationBuilder.AddColumn<bool>(
                name: "Anonymous",
                table: "attachments",
                type: "boolean",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<byte[]>(
                name: "UploadTokenHash",
                table: "attachments",
                type: "bytea",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "anonymous_upload_tokens",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    TokenHash = table.Column<byte[]>(type: "bytea", nullable: false),
                    RecipientUserId = table.Column<Guid>(type: "uuid", nullable: true),
                    GroupId = table.Column<Guid>(type: "uuid", nullable: true),
                    MaxSizeBytes = table.Column<long>(type: "bigint", nullable: false),
                    CreatedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    ExpiresAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    UsedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_anonymous_upload_tokens", x => x.Id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_anonymous_upload_tokens_ExpiresAt",
                table: "anonymous_upload_tokens",
                column: "ExpiresAt");

            migrationBuilder.CreateIndex(
                name: "IX_anonymous_upload_tokens_TokenHash",
                table: "anonymous_upload_tokens",
                column: "TokenHash",
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "anonymous_upload_tokens");

            migrationBuilder.DropColumn(
                name: "Sealed",
                table: "message_envelopes");

            migrationBuilder.DropColumn(
                name: "AllowUnidentifiedFromAnyone",
                table: "devices");

            migrationBuilder.DropColumn(
                name: "DeliveryAccessKeyHash",
                table: "devices");

            migrationBuilder.DropColumn(
                name: "SealedSenderSupported",
                table: "devices");

            migrationBuilder.DropColumn(
                name: "DeliveryAccessKeyHash",
                table: "chat_groups");

            migrationBuilder.DropColumn(
                name: "Anonymous",
                table: "attachments");

            migrationBuilder.DropColumn(
                name: "UploadTokenHash",
                table: "attachments");

            migrationBuilder.AlterColumn<Guid>(
                name: "SenderDeviceId",
                table: "message_envelopes",
                type: "uuid",
                nullable: false,
                defaultValue: new Guid("00000000-0000-0000-0000-000000000000"),
                oldClrType: typeof(Guid),
                oldType: "uuid",
                oldNullable: true);

            migrationBuilder.AlterColumn<Guid>(
                name: "SenderDeviceId",
                table: "attachments",
                type: "uuid",
                nullable: false,
                defaultValue: new Guid("00000000-0000-0000-0000-000000000000"),
                oldClrType: typeof(Guid),
                oldType: "uuid",
                oldNullable: true);
        }
    }
}
