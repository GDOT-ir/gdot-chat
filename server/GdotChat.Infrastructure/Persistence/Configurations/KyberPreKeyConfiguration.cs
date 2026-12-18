using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class KyberPreKeyConfiguration : IEntityTypeConfiguration<KyberPreKey>
{
    public void Configure(EntityTypeBuilder<KyberPreKey> builder)
    {
        builder.ToTable("kyber_pre_keys");
        builder.HasKey(k => k.Id);
        builder.HasIndex(k => new { k.DeviceId, k.KeyId }).IsUnique();
        builder.HasIndex(k => new { k.DeviceId, k.IsLastResort }).HasFilter("\"IsConsumed\" = false");
        builder.HasOne(k => k.Device)
            .WithMany(d => d.KyberPreKeys)
            .HasForeignKey(k => k.DeviceId)
            .OnDelete(DeleteBehavior.Cascade);
    }
}
