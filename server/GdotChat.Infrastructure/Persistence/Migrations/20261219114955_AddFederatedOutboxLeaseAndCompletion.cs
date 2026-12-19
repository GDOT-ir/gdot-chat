using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddFederatedOutboxLeaseAndCompletion : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "CompletedAt",
                table: "federated_outbox",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "LockedUntil",
                table: "federated_outbox",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "IX_federated_outbox_Status_CompletedAt",
                table: "federated_outbox",
                columns: new[] { "Status", "CompletedAt" });

            migrationBuilder.CreateIndex(
                name: "IX_federated_outbox_Status_LockedUntil",
                table: "federated_outbox",
                columns: new[] { "Status", "LockedUntil" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_federated_outbox_Status_CompletedAt",
                table: "federated_outbox");

            migrationBuilder.DropIndex(
                name: "IX_federated_outbox_Status_LockedUntil",
                table: "federated_outbox");

            migrationBuilder.DropColumn(
                name: "CompletedAt",
                table: "federated_outbox");

            migrationBuilder.DropColumn(
                name: "LockedUntil",
                table: "federated_outbox");
        }
    }
}
