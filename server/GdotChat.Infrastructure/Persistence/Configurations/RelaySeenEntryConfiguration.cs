using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class RelaySeenEntryConfiguration : IEntityTypeConfiguration<RelaySeenEntry>
{
    public void Configure(EntityTypeBuilder<RelaySeenEntry> builder)
    {
        builder.ToTable("relay_seen_entries");
        builder.HasKey(r => r.RelayId);
        builder.Property(r => r.SeenAtUtc).IsRequired();
        builder.Property(r => r.ExpiresAtUtc).IsRequired();
        builder.HasIndex(r => r.ExpiresAtUtc);
    }
}
