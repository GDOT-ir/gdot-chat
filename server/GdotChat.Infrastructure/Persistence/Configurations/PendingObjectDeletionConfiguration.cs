using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class PendingObjectDeletionConfiguration : IEntityTypeConfiguration<PendingObjectDeletion>
{
    public void Configure(EntityTypeBuilder<PendingObjectDeletion> builder)
    {
        builder.ToTable("pending_object_deletions");
        builder.HasKey(p => p.Id);
        builder.Property(p => p.ObjectId).IsRequired();
        builder.HasIndex(p => p.ObjectId).IsUnique();
        builder.Property(p => p.ChunkCount).IsRequired();
        builder.Property(p => p.Reason).HasMaxLength(64).IsRequired();
        builder.Property(p => p.CreatedAt).IsRequired();
        builder.Property(p => p.Attempts).HasDefaultValue(0).IsRequired();
        builder.Property(p => p.NextRetryAt).IsRequired();
        builder.Property(p => p.LastError).HasMaxLength(500);
        builder.HasIndex(p => new { p.NextRetryAt, p.CreatedAt });
    }
}
