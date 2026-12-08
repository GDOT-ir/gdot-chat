using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class StoredDeviceListConfiguration : IEntityTypeConfiguration<StoredDeviceList>
{
    public void Configure(EntityTypeBuilder<StoredDeviceList> builder)
    {
        builder.ToTable("device_lists");
        builder.HasKey(l => l.Id);
        builder.HasIndex(l => new { l.UserId, l.Version }).IsUnique();
        builder.Property(l => l.PrevHash).HasMaxLength(32).IsRequired();
        builder.Property(l => l.ListHash).HasMaxLength(32).IsRequired();
        builder.Property(l => l.Body).IsRequired();
        builder.Property(l => l.SignedEnvelope).IsRequired();
        // Append-only history: never cascade-delete it with the user.
        builder.HasOne<User>().WithMany().HasForeignKey(l => l.UserId).OnDelete(DeleteBehavior.Restrict);
    }
}
