using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class LinkSessions : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "link_sessions",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    SecretHash = table.Column<byte[]>(type: "bytea", maxLength: 32, nullable: false),
                    NewDeviceId = table.Column<Guid>(type: "uuid", nullable: false),
                    RegistrationId = table.Column<int>(type: "integer", nullable: false),
                    IdentityKey = table.Column<byte[]>(type: "bytea", maxLength: 33, nullable: false),
                    DskPublic = table.Column<byte[]>(type: "bytea", maxLength: 65, nullable: false),
                    HardwareLevel = table.Column<byte>(type: "smallint", nullable: false),
                    EphemeralPublic = table.Column<byte[]>(type: "bytea", maxLength: 32, nullable: false),
                    BundleJson = table.Column<string>(type: "text", nullable: false),
                    CreatedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    ExpiresAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    CosignDraft = table.Column<byte[]>(type: "bytea", nullable: true),
                    CosignFirstDeviceId = table.Column<Guid>(type: "uuid", nullable: true),
                    CosignUserId = table.Column<Guid>(type: "uuid", nullable: true),
                    ApprovedUserId = table.Column<Guid>(type: "uuid", nullable: true),
                    ApprovedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    ApprovalCiphertext = table.Column<byte[]>(type: "bytea", nullable: true),
                    ConsumedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_link_sessions", x => x.Id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_link_sessions_CosignUserId",
                table: "link_sessions",
                column: "CosignUserId");

            migrationBuilder.CreateIndex(
                name: "IX_link_sessions_ExpiresAt",
                table: "link_sessions",
                column: "ExpiresAt");

            migrationBuilder.CreateIndex(
                name: "IX_link_sessions_NewDeviceId",
                table: "link_sessions",
                column: "NewDeviceId",
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "link_sessions");
        }
    }
}
