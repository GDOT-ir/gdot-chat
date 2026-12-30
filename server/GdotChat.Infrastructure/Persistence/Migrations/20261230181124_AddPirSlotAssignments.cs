using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations;

/// <inheritdoc />
public partial class _20261230181124_AddPirSlotAssignments : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.CreateTable(
            name: "pir_slot_assignments",
            columns: table => new
            {
                UserId = table.Column<Guid>(type: "uuid", nullable: false),
                SlotIndex = table.Column<int>(type: "integer", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_pir_slot_assignments", x => x.UserId);
                table.ForeignKey(
                    name: "FK_pir_slot_assignments_users_UserId",
                    column: x => x.UserId,
                    principalTable: "users",
                    principalColumn: "Id",
                    onDelete: ReferentialAction.Cascade);
            });

        migrationBuilder.CreateIndex(
            name: "IX_pir_slot_assignments_SlotIndex",
            table: "pir_slot_assignments",
            column: "SlotIndex",
            unique: true);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropTable(
            name: "pir_slot_assignments");
    }
}
