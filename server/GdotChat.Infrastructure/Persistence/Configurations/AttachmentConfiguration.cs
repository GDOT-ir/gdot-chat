using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class AttachmentConfiguration : IEntityTypeConfiguration<Attachment>
{
    public void Configure(EntityTypeBuilder<Attachment> builder)
    {
        builder.ToTable("attachments");
        builder.HasKey(a => a.Id);
        builder.Property(a => a.PlainSizeBytes).IsRequired();
        builder.Property(a => a.ChunkSizeBytes).IsRequired();
        builder.Property(a => a.ChunkCount).IsRequired();
        builder.Property(a => a.Anonymous).HasDefaultValue(false).IsRequired();
        builder.Property(a => a.DownloadTokenHash).HasMaxLength(32);
        builder.Property(a => a.Status).HasConversion<string>().HasMaxLength(32).IsRequired();
        builder.HasIndex(a => new { a.RecipientUserId, a.ExpiresAt });
        builder.HasIndex(a => a.ExpiresAt);
        builder.HasIndex(a => new { a.SenderDeviceId, a.Status });
        builder.HasOne(a => a.SenderDevice).WithMany().HasForeignKey(a => a.SenderDeviceId).IsRequired(false).OnDelete(DeleteBehavior.Restrict);
        builder.HasOne(a => a.RecipientUser).WithMany().HasForeignKey(a => a.RecipientUserId).OnDelete(DeleteBehavior.Restrict);
        builder.HasOne(a => a.Group).WithMany().HasForeignKey(a => a.GroupId).OnDelete(DeleteBehavior.Restrict);
        builder.HasIndex(a => a.GroupId);
    }
}
