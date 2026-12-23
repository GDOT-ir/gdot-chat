using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace GdotChat.Infrastructure.Persistence.Configurations;

public class KtLeafConfiguration : IEntityTypeConfiguration<KtLeaf>
{
    public void Configure(EntityTypeBuilder<KtLeaf> builder)
    {
        builder.ToTable("kt_leaves");
        builder.HasKey(l => l.LeafIndex);
        builder.Property(l => l.LeafIndex).ValueGeneratedNever();
        builder.HasIndex(l => new { l.UserId, l.ListVersion }).IsUnique();
        builder.Property(l => l.ListHash).HasMaxLength(32).IsRequired();
        builder.Property(l => l.LeafHash).HasMaxLength(32).IsRequired();
        // No FK to users: the log outlives accounts.
    }
}

public class KtTreeHeadConfiguration : IEntityTypeConfiguration<KtTreeHead>
{
    public void Configure(EntityTypeBuilder<KtTreeHead> builder)
    {
        builder.ToTable("kt_tree_heads");
        builder.HasKey(h => h.TreeSize);
        builder.Property(h => h.TreeSize).ValueGeneratedNever();
        builder.Property(h => h.RootHash).HasMaxLength(32).IsRequired();
        builder.Property(h => h.Signature).HasMaxLength(64).IsRequired();
    }
}

public class KtWitnessCosignatureConfiguration : IEntityTypeConfiguration<KtWitnessCosignature>
{
    public void Configure(EntityTypeBuilder<KtWitnessCosignature> builder)
    {
        builder.ToTable("kt_witness_cosignatures");
        builder.HasKey(c => new { c.TreeSize, c.WitnessId });
        builder.Property(c => c.WitnessId).HasMaxLength(128).IsRequired();
        builder.Property(c => c.RootHash).HasMaxLength(32).IsRequired();
        builder.Property(c => c.Signature).HasMaxLength(64).IsRequired();
    }
}

public class KtTreeNodeConfiguration : IEntityTypeConfiguration<KtTreeNode>
{
    public void Configure(EntityTypeBuilder<KtTreeNode> builder)
    {
        builder.ToTable("kt_tree_nodes");
        builder.HasKey(n => new { n.Level, n.NodeIndex });
        builder.Property(n => n.Level).ValueGeneratedNever();
        builder.Property(n => n.NodeIndex).ValueGeneratedNever();
        builder.Property(n => n.Hash).HasMaxLength(32).IsRequired();
    }
}
