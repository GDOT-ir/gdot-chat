using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class UserConfiguration : IEntityTypeConfiguration<User>
{
    public void Configure(EntityTypeBuilder<User> builder)
    {
        builder.ToTable("users");
        builder.HasKey(u => u.Id);
        builder.Property(u => u.Username).HasMaxLength(32).IsRequired();
        builder.HasIndex(u => u.Username).IsUnique();
        // PERF-34: partial B-tree index with text_pattern_ops so prefix LIKE searches
        // in UserService.SearchByUsernameAsync use an index scan on active users.
        builder.HasIndex(u => u.Username, "ix_users_username_prefix_active")
            .HasOperators("text_pattern_ops")
            .HasFilter("\"IsDeleted\" = false");
        // Step 10 recovery lookup (GET v1/accounts/recovery?mik=); one account per MIK.
        builder.HasIndex(u => u.MasterIdentityKey).IsUnique();
        builder.Property(u => u.MasterIdentityKey).HasMaxLength(32);
        builder.Property(u => u.UserSigningKey).HasMaxLength(32);
        builder.Property(u => u.CurrentDeviceListVersion).HasDefaultValue(0L);
        builder.Property(u => u.IsDeleted).HasDefaultValue(false).IsRequired();
        builder.Property(u => u.DeletedAt);
        builder.Property(u => u.CreatedAt).IsRequired();
    }
}
