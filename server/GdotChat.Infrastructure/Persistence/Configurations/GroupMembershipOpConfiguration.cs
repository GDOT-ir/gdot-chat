using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class GroupMembershipOpConfiguration : IEntityTypeConfiguration<GroupMembershipOpRecord>
{
    public void Configure(EntityTypeBuilder<GroupMembershipOpRecord> builder)
    {
        builder.ToTable("group_membership_ops");
        builder.HasKey(o => o.Id);
        builder.Property(o => o.Body).IsRequired();
        builder.Property(o => o.Signature).HasMaxLength(64).IsRequired();
        builder.HasIndex(o => new { o.GroupId, o.Epoch }).IsUnique();
        builder.HasOne(o => o.Group)
            .WithMany()
            .HasForeignKey(o => o.GroupId)
            .OnDelete(DeleteBehavior.Cascade);
    }
}
