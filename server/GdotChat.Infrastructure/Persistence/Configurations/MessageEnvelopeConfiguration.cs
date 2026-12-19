using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class MessageEnvelopeConfiguration : IEntityTypeConfiguration<MessageEnvelope>
{
    public void Configure(EntityTypeBuilder<MessageEnvelope> builder)
    {
        builder.ToTable("message_envelopes");
        builder.HasOne(e => e.Group)
            .WithMany()
            .HasForeignKey(e => e.GroupId)
            .OnDelete(DeleteBehavior.SetNull);
        builder.HasIndex(e => e.GroupId);
        builder.HasKey(e => e.Id);
        builder.Property(e => e.MessageType).IsRequired();
        builder.Property(e => e.Sealed).HasDefaultValue(false).IsRequired();
        builder.Property(e => e.Ciphertext).IsRequired();
        builder.Property(e => e.OriginServerDomain).HasMaxLength(255);
        builder.Property(e => e.IdempotencyKey).HasMaxLength(128);
        builder.HasIndex(e => e.IdempotencyKey)
            .IsUnique()
            .HasFilter("\"IdempotencyKey\" IS NOT NULL");
        builder.HasIndex(e => new { e.RecipientDeviceId, e.CreatedAt });
        builder.HasIndex(e => e.ExpiresAt);
        builder.HasOne(e => e.SenderDevice).WithMany().HasForeignKey(e => e.SenderDeviceId).IsRequired(false).OnDelete(DeleteBehavior.Restrict);
        builder.HasOne(e => e.RecipientDevice).WithMany().HasForeignKey(e => e.RecipientDeviceId).OnDelete(DeleteBehavior.Restrict);
    }
}
