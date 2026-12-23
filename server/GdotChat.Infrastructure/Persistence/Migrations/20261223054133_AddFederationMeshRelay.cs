using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddFederationMeshRelay : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<bool>(
                name: "AllowRelayTransit",
                table: "federated_peers",
                type: "boolean",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<string>(
                name: "RelayEncryptionPublicKey",
                table: "federated_peers",
                type: "character varying(128)",
                maxLength: 128,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "FinalDestinationDomain",
                table: "federated_outbox",
                type: "character varying(255)",
                maxLength: 255,
                nullable: true);

            migrationBuilder.AddColumn<bool>(
                name: "IsRelayEnvelope",
                table: "federated_outbox",
                type: "boolean",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<string>(
                name: "NextHopDomain",
                table: "federated_outbox",
                type: "character varying(255)",
                maxLength: 255,
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "RelayId",
                table: "federated_outbox",
                type: "uuid",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "relay_seen_entries",
                columns: table => new
                {
                    RelayId = table.Column<Guid>(type: "uuid", nullable: false),
                    SeenAtUtc = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    ExpiresAtUtc = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_relay_seen_entries", x => x.RelayId);
                });

            migrationBuilder.CreateIndex(
                name: "IX_federated_outbox_RelayId",
                table: "federated_outbox",
                column: "RelayId");

            migrationBuilder.CreateIndex(
                name: "IX_relay_seen_entries_ExpiresAtUtc",
                table: "relay_seen_entries",
                column: "ExpiresAtUtc");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "relay_seen_entries");

            migrationBuilder.DropIndex(
                name: "IX_federated_outbox_RelayId",
                table: "federated_outbox");

            migrationBuilder.DropColumn(
                name: "AllowRelayTransit",
                table: "federated_peers");

            migrationBuilder.DropColumn(
                name: "RelayEncryptionPublicKey",
                table: "federated_peers");

            migrationBuilder.DropColumn(
                name: "FinalDestinationDomain",
                table: "federated_outbox");

            migrationBuilder.DropColumn(
                name: "IsRelayEnvelope",
                table: "federated_outbox");

            migrationBuilder.DropColumn(
                name: "NextHopDomain",
                table: "federated_outbox");

            migrationBuilder.DropColumn(
                name: "RelayId",
                table: "federated_outbox");
        }
    }
}
