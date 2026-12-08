using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class AuthChallengeConfiguration : IEntityTypeConfiguration<AuthChallenge>
{
    public void Configure(EntityTypeBuilder<AuthChallenge> builder)
    {
        builder.ToTable("auth_challenges");
        builder.HasKey(c => c.Id);
        builder.Property(c => c.NonceHash).HasMaxLength(32).IsRequired();
        builder.HasIndex(c => c.DeviceId);
        builder.HasIndex(c => c.ExpiresAt);
        // No FK to devices on purpose (challenges are issued for unknown ids too).
    }
}
