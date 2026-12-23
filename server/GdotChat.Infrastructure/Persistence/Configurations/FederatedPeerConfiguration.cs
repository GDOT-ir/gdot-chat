using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class FederatedPeerConfiguration : IEntityTypeConfiguration<FederatedPeer>
{
    public void Configure(EntityTypeBuilder<FederatedPeer> builder)
    {
        builder.ToTable("federated_peers");
        builder.HasKey(p => p.Domain);
        builder.Property(p => p.Domain).HasMaxLength(255).IsRequired();
        builder.Property(p => p.ServerId).HasMaxLength(64);
        builder.Property(p => p.Enabled).HasDefaultValue(true).IsRequired();
        builder.Property(p => p.AllowRelayTransit).HasDefaultValue(false).IsRequired();
        builder.Property(p => p.RelayEncryptionPublicKey).HasMaxLength(128);
        builder.Property(p => p.CircuitState).HasMaxLength(32).HasDefaultValue("closed").IsRequired();
        builder.Property(p => p.ConsecutiveFailures).HasDefaultValue(0).IsRequired();
        builder.Property(p => p.LastError).HasMaxLength(1024);
        builder.Property(p => p.UpdatedAt).IsRequired();
    }
}
