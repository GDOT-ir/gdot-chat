using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class HistoryBlobConfiguration : IEntityTypeConfiguration<HistoryBlob>
{
    public void Configure(EntityTypeBuilder<HistoryBlob> builder)
    {
        builder.ToTable("history_blobs");
        builder.HasKey(b => b.Id);
        builder.Property(b => b.SizeBytes).IsRequired();
        builder.Property(b => b.ChunkSizeBytes).IsRequired();
        builder.Property(b => b.ChunkCount).IsRequired();
        builder.Property(b => b.Status).HasConversion<string>().HasMaxLength(32).IsRequired();
        builder.HasIndex(b => new { b.SenderDeviceId, b.ExpiresAt });
        builder.HasIndex(b => new { b.RecipientDeviceId, b.ExpiresAt });
        builder.HasIndex(b => b.ExpiresAt);
        builder.HasOne<User>().WithMany().HasForeignKey(b => b.UserId).OnDelete(DeleteBehavior.Cascade);
        builder.HasOne<Device>().WithMany().HasForeignKey(b => b.SenderDeviceId).OnDelete(DeleteBehavior.Restrict);
        builder.HasOne<Device>().WithMany().HasForeignKey(b => b.RecipientDeviceId).OnDelete(DeleteBehavior.Restrict);
    }
}
