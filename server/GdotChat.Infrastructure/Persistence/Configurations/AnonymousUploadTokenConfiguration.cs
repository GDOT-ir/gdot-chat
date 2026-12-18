using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class AnonymousUploadTokenConfiguration : IEntityTypeConfiguration<AnonymousUploadToken>
{
    public void Configure(EntityTypeBuilder<AnonymousUploadToken> builder)
    {
        builder.ToTable("anonymous_upload_tokens");
        builder.HasKey(t => t.Id);
        builder.Property(t => t.TokenHash).IsRequired();
        builder.HasIndex(t => t.TokenHash).IsUnique();
        builder.HasIndex(t => t.ExpiresAt);
    }
}
