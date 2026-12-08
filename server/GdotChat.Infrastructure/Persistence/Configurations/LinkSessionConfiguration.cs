using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class LinkSessionConfiguration : IEntityTypeConfiguration<LinkSession>
{
    public void Configure(EntityTypeBuilder<LinkSession> builder)
    {
        builder.ToTable("link_sessions");
        builder.HasKey(s => s.Id);
        builder.Property(s => s.SecretHash).HasMaxLength(32).IsRequired();
        builder.Property(s => s.IdentityKey).HasMaxLength(33).IsRequired();
        builder.Property(s => s.DskPublic).HasMaxLength(65).IsRequired();
        builder.Property(s => s.EphemeralPublic).HasMaxLength(32).IsRequired();
        builder.Property(s => s.BundleJson).IsRequired();
        builder.HasIndex(s => s.NewDeviceId).IsUnique();
        builder.HasIndex(s => s.ExpiresAt);
        builder.HasIndex(s => s.CosignUserId);
        // No FK to users / devices: the new device does not exist until a list adds it.
    }
}
