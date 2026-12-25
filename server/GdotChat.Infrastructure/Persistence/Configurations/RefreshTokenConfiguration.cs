using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class RefreshTokenConfiguration : IEntityTypeConfiguration<RefreshToken>
{
    public void Configure(EntityTypeBuilder<RefreshToken> builder)
    {
        builder.ToTable("refresh_tokens");
        builder.HasKey(t => t.Id);
        builder.Property(t => t.TokenHash).HasMaxLength(64).IsRequired();
        builder.HasIndex(t => t.TokenHash).IsUnique();
        builder.HasIndex(t => t.ExpiresAt);
        // Non-filtered FK index for full-device revokes (logout) and FK checks.
        builder.HasIndex(t => t.DeviceId, "IX_refresh_tokens_DeviceId");
        // PERF-21: filtered index for fast active-token revocation on reuse detection.
        builder.HasIndex(t => t.DeviceId, "IX_refresh_tokens_DeviceId_Active")
            .HasFilter("\"RevokedAt\" IS NULL");
        builder.Property(t => t.SuccessorCiphertext).HasColumnType("text");
        builder.HasOne(t => t.Device).WithMany(d => d.RefreshTokens).HasForeignKey(t => t.DeviceId).OnDelete(DeleteBehavior.Cascade);
    }
}
