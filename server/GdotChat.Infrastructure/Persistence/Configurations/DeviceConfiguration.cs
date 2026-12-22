using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class DeviceConfiguration : IEntityTypeConfiguration<Device>
{
    public void Configure(EntityTypeBuilder<Device> builder)
    {
        builder.ToTable("devices");
        builder.HasKey(d => d.Id);
        builder.Property(d => d.Name).HasMaxLength(64).IsRequired();
        builder.Property(d => d.IdentityKeyPublic).IsRequired();
        builder.Property(d => d.DskPublic).HasMaxLength(65);
        builder.Property(d => d.HardwareLevel).HasConversion<short?>();
        builder.Property(d => d.State).HasConversion<short>().HasDefaultValue(DeviceState.Active).HasSentinel((DeviceState)0);
        builder.Property(d => d.AllowUnidentifiedFromAnyone).HasDefaultValue(false).IsRequired();
        builder.Property(d => d.SealedSenderSupported).HasDefaultValue(false).IsRequired();
        builder.Property(d => d.PushToken).HasMaxLength(4096);
        builder.Property(d => d.PushPlatform).HasMaxLength(16);
        builder.Property(d => d.AppVersion).HasMaxLength(32);
        builder.HasIndex(d => new { d.UserId, d.RegistrationId }).IsUnique();
        builder.HasOne(d => d.User).WithMany(u => u.Devices).HasForeignKey(d => d.UserId).OnDelete(DeleteBehavior.Cascade);
    }
}
