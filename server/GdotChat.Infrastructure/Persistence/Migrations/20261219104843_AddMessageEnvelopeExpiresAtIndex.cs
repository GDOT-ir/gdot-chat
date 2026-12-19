using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GdotChat.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    /// <remarks>
    /// PERF-01: B-tree index on message_envelopes."ExpiresAt" so the hourly batched purge
    /// uses an index range scan instead of a full table scan. The accompanying model snapshot
    /// update also realigns the IdempotencyKey / OriginServerDomain columns (already created by
    /// AddFederation) onto MessageEnvelope, where they actually live.
    /// </remarks>
    public partial class AddMessageEnvelopeExpiresAtIndex : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateIndex(
                name: "IX_message_envelopes_ExpiresAt",
                table: "message_envelopes",
                column: "ExpiresAt");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_message_envelopes_ExpiresAt",
                table: "message_envelopes");
        }
    }
}
