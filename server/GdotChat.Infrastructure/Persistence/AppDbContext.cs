using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;

namespace GdotChat.Infrastructure.Persistence;

public class AppDbContext : DbContext
{
    public AppDbContext(DbContextOptions<AppDbContext> options) : base(options) { }

    public DbSet<User> Users => Set<User>();
    public DbSet<Device> Devices => Set<Device>();
    public DbSet<SignedPreKey> SignedPreKeys => Set<SignedPreKey>();
    public DbSet<OneTimePreKey> OneTimePreKeys => Set<OneTimePreKey>();
    public DbSet<KyberPreKey> KyberPreKeys => Set<KyberPreKey>();
    public DbSet<MessageEnvelope> MessageEnvelopes => Set<MessageEnvelope>();
    public DbSet<RefreshToken> RefreshTokens => Set<RefreshToken>();
    public DbSet<Attachment> Attachments => Set<Attachment>();
    public DbSet<AttachmentDownload> AttachmentDownloads => Set<AttachmentDownload>();
    public DbSet<ChatGroup> ChatGroups => Set<ChatGroup>();
    public DbSet<GroupMember> GroupMembers => Set<GroupMember>();
    public DbSet<GroupMembershipOpRecord> GroupMembershipOps => Set<GroupMembershipOpRecord>();
    public DbSet<StoredDeviceList> DeviceLists => Set<StoredDeviceList>();
    public DbSet<KtLeaf> KtLeaves => Set<KtLeaf>();
    public DbSet<KtTreeHead> KtTreeHeads => Set<KtTreeHead>();
    public DbSet<KtWitnessCosignature> KtWitnessCosignatures => Set<KtWitnessCosignature>();
    public DbSet<KtTreeNode> KtTreeNodes => Set<KtTreeNode>();
    public DbSet<AuthChallenge> AuthChallenges => Set<AuthChallenge>();
    public DbSet<LinkSession> LinkSessions => Set<LinkSession>();
    public DbSet<HistoryBlob> HistoryBlobs => Set<HistoryBlob>();
    public DbSet<AnonymousUploadToken> AnonymousUploadTokens => Set<AnonymousUploadToken>();
    public DbSet<FederatedPeer> FederatedPeers => Set<FederatedPeer>();
    public DbSet<FederatedOutboxItem> FederatedOutbox => Set<FederatedOutboxItem>();
    public DbSet<FederatedGroupRoute> FederatedGroupRoutes => Set<FederatedGroupRoute>();
    public DbSet<RelaySeenEntry> RelaySeenEntries => Set<RelaySeenEntry>();
    public DbSet<PendingObjectDeletion> PendingObjectDeletions => Set<PendingObjectDeletion>();
    public DbSet<ProfilePhoto> ProfilePhotos => Set<ProfilePhoto>();
    public DbSet<PirSlotAssignment> PirSlotAssignments => Set<PirSlotAssignment>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.ApplyConfigurationsFromAssembly(typeof(AppDbContext).Assembly);
        base.OnModelCreating(modelBuilder);
    }
}
