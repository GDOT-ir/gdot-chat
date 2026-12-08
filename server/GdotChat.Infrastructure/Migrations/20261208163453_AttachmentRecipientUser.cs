using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class AttachmentRecipientUser : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // BUG-04 (D1: no real users, no data migration): old 1:1 rows were tied to one
            // recipient device and cannot be mapped; drop them. Their encrypted chunks stay in the
            // bucket until the D1 wipe (they can no longer be fetched through the API).
            migrationBuilder.Sql("DELETE FROM attachments WHERE \"GroupId\" IS NULL;");

            migrationBuilder.DropForeignKey(
                name: "FK_attachments_devices_RecipientDeviceId",
                table: "attachments");

            migrationBuilder.DropIndex(
                name: "IX_attachments_RecipientDeviceId_ExpiresAt",
                table: "attachments");

            migrationBuilder.DropColumn(
                name: "RecipientDeviceId",
                table: "attachments");

            migrationBuilder.AddColumn<Guid>(
                name: "RecipientUserId",
                table: "attachments",
                type: "uuid",
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "IX_attachments_RecipientUserId_ExpiresAt",
                table: "attachments",
                columns: new[] { "RecipientUserId", "ExpiresAt" });

            migrationBuilder.AddForeignKey(
                name: "FK_attachments_users_RecipientUserId",
                table: "attachments",
                column: "RecipientUserId",
                principalTable: "users",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(
                name: "FK_attachments_users_RecipientUserId",
                table: "attachments");

            migrationBuilder.DropIndex(
                name: "IX_attachments_RecipientUserId_ExpiresAt",
                table: "attachments");

            migrationBuilder.DropColumn(
                name: "RecipientUserId",
                table: "attachments");

            migrationBuilder.AddColumn<Guid>(
                name: "RecipientDeviceId",
                table: "attachments",
                type: "uuid",
                nullable: false,
                defaultValue: new Guid("00000000-0000-0000-0000-000000000000"));

            migrationBuilder.CreateIndex(
                name: "IX_attachments_RecipientDeviceId_ExpiresAt",
                table: "attachments",
                columns: new[] { "RecipientDeviceId", "ExpiresAt" });

            migrationBuilder.AddForeignKey(
                name: "FK_attachments_devices_RecipientDeviceId",
                table: "attachments",
                column: "RecipientDeviceId",
                principalTable: "devices",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);
        }
    }
}
