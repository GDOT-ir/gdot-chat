using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddFederation : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "IdempotencyKey",
                table: "message_envelopes",
                type: "character varying(128)",
                maxLength: 128,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "OriginServerDomain",
                table: "message_envelopes",
                type: "character varying(255)",
                maxLength: 255,
                nullable: true);

            migrationBuilder.CreateTable(
                name: "federated_group_routes",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    GroupId = table.Column<Guid>(type: "uuid", nullable: false),
                    HomeServerDomain = table.Column<string>(type: "character varying(255)", maxLength: 255, nullable: false),
                    RemoteUserId = table.Column<Guid>(type: "uuid", nullable: false),
                    RemoteServerDomain = table.Column<string>(type: "character varying(255)", maxLength: 255, nullable: false),
                    Role = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false, defaultValue: "member"),
                    JoinedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    LeftAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_federated_group_routes", x => x.Id);
                });

            migrationBuilder.CreateTable(
                name: "federated_outbox",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    IdempotencyKey = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: false),
                    TargetServerDomain = table.Column<string>(type: "character varying(255)", maxLength: 255, nullable: false),
                    EndpointPath = table.Column<string>(type: "character varying(512)", maxLength: 512, nullable: false),
                    PayloadJson = table.Column<string>(type: "text", nullable: false),
                    AttemptCount = table.Column<int>(type: "integer", nullable: false),
                    NextAttemptAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    Status = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false, defaultValue: "pending"),
                    LastError = table.Column<string>(type: "character varying(1024)", maxLength: 1024, nullable: true),
                    CreatedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    ExpiresAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_federated_outbox", x => x.Id);
                });

            migrationBuilder.CreateTable(
                name: "federated_peers",
                columns: table => new
                {
                    Domain = table.Column<string>(type: "character varying(255)", maxLength: 255, nullable: false),
                    ServerId = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: true),
                    Enabled = table.Column<bool>(type: "boolean", nullable: false, defaultValue: true),
                    CircuitState = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false, defaultValue: "closed"),
                    ConsecutiveFailures = table.Column<int>(type: "integer", nullable: false, defaultValue: 0),
                    CircuitOpenedUntil = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    LastSuccessAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    LastError = table.Column<string>(type: "character varying(1024)", maxLength: 1024, nullable: true),
                    UpdatedAt = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_federated_peers", x => x.Domain);
                });

            migrationBuilder.CreateIndex(
                name: "IX_message_envelopes_IdempotencyKey",
                table: "message_envelopes",
                column: "IdempotencyKey",
                unique: true,
                filter: "\"IdempotencyKey\" IS NOT NULL");

            migrationBuilder.CreateIndex(
                name: "IX_federated_group_routes_GroupId",
                table: "federated_group_routes",
                column: "GroupId");

            migrationBuilder.CreateIndex(
                name: "IX_federated_group_routes_GroupId_RemoteUserId_RemoteServerDomain",
                table: "federated_group_routes",
                columns: new[] { "GroupId", "RemoteUserId", "RemoteServerDomain" });

            migrationBuilder.CreateIndex(
                name: "IX_federated_outbox_IdempotencyKey",
                table: "federated_outbox",
                column: "IdempotencyKey",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_federated_outbox_Status_NextAttemptAt",
                table: "federated_outbox",
                columns: new[] { "Status", "NextAttemptAt" });

            migrationBuilder.CreateIndex(
                name: "IX_federated_outbox_TargetServerDomain",
                table: "federated_outbox",
                column: "TargetServerDomain");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "federated_group_routes");

            migrationBuilder.DropTable(
                name: "federated_outbox");

            migrationBuilder.DropTable(
                name: "federated_peers");

            migrationBuilder.DropIndex(
                name: "IX_message_envelopes_IdempotencyKey",
                table: "message_envelopes");

            migrationBuilder.DropColumn(
                name: "IdempotencyKey",
                table: "message_envelopes");

            migrationBuilder.DropColumn(
                name: "OriginServerDomain",
                table: "message_envelopes");
        }
    }
}
