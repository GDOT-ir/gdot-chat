using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class AttachmentDownloadConfiguration : IEntityTypeConfiguration<AttachmentDownload>
{
    public void Configure(EntityTypeBuilder<AttachmentDownload> builder)
    {
        builder.ToTable("attachment_downloads");
        builder.HasKey(d => new { d.AttachmentId, d.DeviceId });
        builder.Property(d => d.CreatedAt).IsRequired();
        builder.HasOne(d => d.Attachment)
            .WithMany()
            .HasForeignKey(d => d.AttachmentId)
            .OnDelete(DeleteBehavior.Cascade);
        builder.HasOne(d => d.Device)
            .WithMany()
            .HasForeignKey(d => d.DeviceId)
            .OnDelete(DeleteBehavior.Cascade);
        builder.HasIndex(d => new { d.AttachmentId, d.CompletedAt });
    }
}
