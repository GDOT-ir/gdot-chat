using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

[ExpectUniqueIndex("GroupId", "RemoteUserId", "RemoteServerDomain")]
public class FederatedGroupRouteConfiguration : IEntityTypeConfiguration<FederatedGroupRoute>
{
    public void Configure(EntityTypeBuilder<FederatedGroupRoute> builder)
    {
        builder.ToTable("federated_group_routes");
        builder.HasKey(r => r.Id);
        builder.Property(r => r.HomeServerDomain).HasMaxLength(255).IsRequired();
        builder.Property(r => r.RemoteServerDomain).HasMaxLength(255).IsRequired();
        builder.Property(r => r.Role).HasMaxLength(32).HasDefaultValue("member").IsRequired();
        builder.HasIndex(r => new { r.GroupId, r.RemoteUserId, r.RemoteServerDomain });
        builder.HasIndex(r => r.GroupId);
    }
}
