using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class PirSlotAssignmentConfiguration : IEntityTypeConfiguration<PirSlotAssignment>
{
    public void Configure(EntityTypeBuilder<PirSlotAssignment> builder)
    {
        builder.ToTable("pir_slot_assignments");
        builder.HasKey(p => p.UserId);
        builder.Property(p => p.SlotIndex).IsRequired();
        // Two users can never share a slot, including under concurrent assignment from several instances.
        builder.HasIndex(p => p.SlotIndex).IsUnique();
        builder.HasOne<User>().WithMany().HasForeignKey(p => p.UserId).OnDelete(DeleteBehavior.Cascade);
    }
}
