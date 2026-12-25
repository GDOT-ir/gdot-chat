using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class DropDeviceRegistrationIdUniqueIndex : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_devices_UserId_RegistrationId",
                table: "devices");

            migrationBuilder.CreateIndex(
                name: "IX_devices_UserId",
                table: "devices",
                column: "UserId");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_devices_UserId",
                table: "devices");

            migrationBuilder.CreateIndex(
                name: "IX_devices_UserId_RegistrationId",
                table: "devices",
                columns: new[] { "UserId", "RegistrationId" },
                unique: true);
        }
    }
}
