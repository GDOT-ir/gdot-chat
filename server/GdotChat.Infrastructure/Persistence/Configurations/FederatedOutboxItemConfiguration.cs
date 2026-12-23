using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class FederatedOutboxItemConfiguration : IEntityTypeConfiguration<FederatedOutboxItem>
{
    public void Configure(EntityTypeBuilder<FederatedOutboxItem> builder)
    {
        builder.ToTable("federated_outbox");
        builder.HasKey(o => o.Id);
        builder.Property(o => o.IdempotencyKey).HasMaxLength(128).IsRequired();
        builder.HasIndex(o => o.IdempotencyKey).IsUnique();
        builder.Property(o => o.TargetServerDomain).HasMaxLength(255).IsRequired();
        builder.Property(o => o.EndpointPath).HasMaxLength(512).IsRequired();
        builder.Property(o => o.PayloadJson).IsRequired();
        builder.Property(o => o.IsRelayEnvelope).HasDefaultValue(false).IsRequired();
        builder.Property(o => o.RelayId);
        builder.HasIndex(o => o.RelayId);
        builder.Property(o => o.NextHopDomain).HasMaxLength(255);
        builder.Property(o => o.FinalDestinationDomain).HasMaxLength(255);
        builder.Property(o => o.Status).HasMaxLength(32).HasDefaultValue("pending").IsRequired();
        builder.Property(o => o.LastError).HasMaxLength(1024);
        builder.HasIndex(o => new { o.Status, o.NextAttemptAt });
        builder.HasIndex(o => o.TargetServerDomain);
        builder.HasIndex(o => new { o.Status, o.CompletedAt });
        builder.HasIndex(o => new { o.Status, o.LockedUntil });
    }
}
