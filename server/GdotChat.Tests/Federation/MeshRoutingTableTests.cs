using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

public sealed class MeshRoutingTableTests
{
    private sealed class MutableOptionsMonitor<T> : IOptionsMonitor<T>
    {
        public MutableOptionsMonitor(T current) => CurrentValue = current;
        public T CurrentValue { get; set; }
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    private sealed class Node
    {
        public string Domain { get; }
        public Ed25519FederationSigner Signer { get; }
        public string PubKey => Convert.ToBase64String(Signer.PublicKey);
        public FederationOptions Options { get; }
        public FederationPeerRegistry Registry { get; }
        public PeerCircuitBreaker Breaker { get; }
        public MeshRoutingTable Table { get; }

        public Node(string domain, Func<DateTimeOffset>? clock = null, Action<FederationRelayOptions>? configureRelay = null)
        {
            Domain = domain;
            Signer = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
            Options = new FederationOptions
            {
                Enabled = true,
                ServerDomain = domain,
                Relay = new FederationRelayOptions
                {
                    Enabled = true,
                    DefaultMaxHops = 5,
                    MaxHopsCap = 5,
                    RouteTtlSeconds = 300,
                    BlackHoleThreshold = 3,
                    BlackHoleGraceSeconds = 30,
                    RouteCircuitOpenSeconds = 120,
                }
            };
            configureRelay?.Invoke(Options.Relay);
            Registry = new FederationPeerRegistry(new MutableOptionsMonitor<FederationOptions>(Options));
            Breaker = new PeerCircuitBreaker(failureThreshold: 3, openDuration: TimeSpan.FromSeconds(60), clock: clock);
            Table = new MeshRoutingTable(new MutableOptionsMonitor<FederationOptions>(Options), Registry, Breaker, clock);
        }

        public void AddPeer(Node peer, bool allowRelayTransit = true)
        {
            Options.Peers.Add(new FederationPeerConfig
            {
                Domain = peer.Domain,
                BaseUrl = $"https://{peer.Domain}",
                PublicKeyBase64 = peer.PubKey,
                Enabled = true,
                AllowRelayTransit = allowRelayTransit,
            });
        }
    }

    [Fact]
    public void MergeAnnouncement_RejectsBadSignature_Cycles_MaxHops_AndNonTransitPeer()
    {
        var now = DateTimeOffset.UtcNow;
        var a = new Node("a.example", () => now);
        var b = new Node("b.example", () => now);
        var rogue = new Node("rogue.example", () => now);
        var noTransit = new Node("notransit.example", () => now);
        a.AddPeer(b, allowRelayTransit: true);
        a.AddPeer(noTransit, allowRelayTransit: false);

        // Non-transit peer rejected
        var ntAnn = RelayEnvelopeCrypto.SignRouteAnnouncement(noTransit.Signer, noTransit.Domain,
            [new("c.example", 1, [noTransit.Domain, "c.example"])], TimeSpan.FromMinutes(5), now);
        var ntRes = a.Table.MergeAnnouncement(ntAnn, noTransit.Domain, now);
        Assert.False(ntRes.Accepted);
        Assert.Equal("RELAY_TRANSIT_FORBIDDEN", ntRes.ErrorCode);

        // Forged signature rejected
        var forged = RelayEnvelopeCrypto.SignRouteAnnouncement(rogue.Signer, b.Domain,
            [new("c.example", 1, [b.Domain, "c.example"])], TimeSpan.FromMinutes(5), now);
        var forgedRes = a.Table.MergeAnnouncement(forged, b.Domain, now);
        Assert.False(forgedRes.Accepted);
        Assert.Equal("INVALID_ROUTE_SIGNATURE", forgedRes.ErrorCode);

        // Mixed valid + cycle + self-in-path + >5 hops + duplicate hop
        var mixed = RelayEnvelopeCrypto.SignRouteAnnouncement(b.Signer, b.Domain,
            [
                new("c.example", 1, [b.Domain, "c.example"]),                                   // VALID (local hops = 2)
                new("d.example", 2, [b.Domain, a.Domain, "d.example"]),                         // CYCLE (contains self)
                new("e.example", 3, [b.Domain, "x.example", "x.example", "e.example"]),         // CYCLE (duplicate hop)
                new("f.example", 5, [b.Domain, "n1.example", "n2.example", "n3.example", "n4.example", "f.example"]), // TOO LONG (local = 6 > 5)
            ], TimeSpan.FromMinutes(5), now);
        var res = a.Table.MergeAnnouncement(mixed, b.Domain, now);
        Assert.True(res.Accepted);
        Assert.Equal(1, res.AcceptedRoutes);
        Assert.Equal(3, res.RejectedRoutes);
        Assert.Single(a.Table.GetRoutesSnapshot("c.example", now));
        Assert.Empty(a.Table.GetRoutesSnapshot("d.example", now));
        Assert.Empty(a.Table.GetRoutesSnapshot("e.example", now));
        Assert.Empty(a.Table.GetRoutesSnapshot("f.example", now));
    }

    [Fact]
    public void FiftyServerMesh_ConvergesAutomaticallyWithinFiveHops_AndReroutesAroundCutLink()
    {
        var now = DateTimeOffset.UtcNow;
        const int count = 50;
        var nodes = Enumerable.Range(0, count)
            .Select(i => new Node($"s{i:00}.mesh.example", () => now))
            .ToArray();

        // Build a sparse connected 50-server graph:
        // Ring (i <-> i+1) + chords (i <-> i+7, i <-> i+13) -> diameter <= 5 hops.
        var adjacency = Enumerable.Range(0, count).Select(_ => new HashSet<int>()).ToArray();
        void Link(int u, int v)
        {
            if (u == v) return;
            adjacency[u].Add(v);
            adjacency[v].Add(u);
            nodes[u].AddPeer(nodes[v], allowRelayTransit: true);
            nodes[v].AddPeer(nodes[u], allowRelayTransit: true);
        }

        for (var i = 0; i < count; i++)
        {
            Link(i, (i + 1) % count);
            Link(i, (i + 7) % count);
            Link(i, (i + 13) % count);
        }

        // Run 5 rounds of signed gossip across the 50-server mesh.
        for (var round = 0; round < 5; round++)
        {
            var announcements = nodes.Select(n => n.Table.BuildSignedAnnouncement(n.Signer, now)).ToArray();
            for (var i = 0; i < count; i++)
            {
                foreach (var nbr in adjacency[i])
                {
                    var merge = nodes[nbr].Table.MergeAnnouncement(announcements[i], nodes[i].Domain, now);
                    Assert.True(merge.Accepted);
                }
            }
        }

        // Verify s00 can reach distant servers (e.g., s25, s31, s42) automatically with valid cycle-free <=5-hop paths.
        var target = nodes[25].Domain;
        var candidates = nodes[0].Table.SelectRelayCandidates(target, maxCandidates: 2, now: now);
        Assert.Equal(2, candidates.Count);
        Assert.NotEqual(candidates[0], candidates[1]);

        var routesToTarget = nodes[0].Table.GetRoutesSnapshot(target, now);
        Assert.NotEmpty(routesToTarget);
        Assert.All(routesToTarget, r =>
        {
            Assert.InRange(r.HopCount, 2, 5);
            Assert.Equal(r.PathDomains.Count, r.HopCount);
            Assert.Equal(target, r.PathDomains[^1]);
            Assert.Equal(r.PathDomains.Count, r.PathDomains.Distinct(StringComparer.Ordinal).Count());
        });

        // Simulate severing the primary next hop from s00 -> automatic failover to alternate path!
        var primary = candidates[0];
        nodes[0].Breaker.RecordFailure(primary);
        nodes[0].Breaker.RecordFailure(primary);
        nodes[0].Breaker.RecordFailure(primary);
        Assert.True(nodes[0].Breaker.IsOpen(primary));

        var afterCut = nodes[0].Table.SelectRelayCandidates(target, maxCandidates: 2, now: now);
        Assert.NotEmpty(afterCut);
        Assert.DoesNotContain(primary, afterCut);
        Assert.Equal(candidates[1], afterCut[0]);
    }

    [Fact]
    public void SelectRelayCandidates_PrefersNodeDisjointPaths_AndStaticOverrides()
    {
        var now = DateTimeOffset.UtcNow;
        var a = new Node("a.example", () => now);
        var b = new Node("b.example", () => now);
        var d = new Node("d.example", () => now);
        var e = new Node("e.example", () => now);
        var f = new Node("f.example", () => now);
        var g = new Node("g.example", () => now);
        var c = new Node("c.example", () => now);

        a.AddPeer(b); a.AddPeer(g); a.AddPeer(e);
        // b announces c via d (3 hops from a: b -> d -> c)
        a.Table.MergeAnnouncement(RelayEnvelopeCrypto.SignRouteAnnouncement(b.Signer, b.Domain,
            [new(c.Domain, 2, [b.Domain, d.Domain, c.Domain])], TimeSpan.FromMinutes(5), now), b.Domain, now);
        // g ALSO announces c via d (shares intermediate d with b!)
        a.Table.MergeAnnouncement(RelayEnvelopeCrypto.SignRouteAnnouncement(g.Signer, g.Domain,
            [new(c.Domain, 2, [g.Domain, d.Domain, c.Domain])], TimeSpan.FromMinutes(5), now), g.Domain, now);
        // e announces c via f (completely disjoint intermediate f!)
        a.Table.MergeAnnouncement(RelayEnvelopeCrypto.SignRouteAnnouncement(e.Signer, e.Domain,
            [new(c.Domain, 2, [e.Domain, f.Domain, c.Domain])], TimeSpan.FromMinutes(5), now), e.Domain, now);

        var disjoint = a.Table.SelectRelayCandidates(c.Domain, maxCandidates: 2, now: now);
        Assert.Equal(2, disjoint.Count);
        Assert.Equal(b.Domain, disjoint[0]);
        Assert.Equal(e.Domain, disjoint[1]); // Skipped g because g shares intermediate d with b!

        // Static override takes precedence over dynamic routes.
        a.Options.Relay.StaticRoutes.Add(new StaticRelayRouteConfig
        {
            DestinationDomain = c.Domain,
            RelayPeers = [g.Domain],
        });
        var overridden = a.Table.SelectRelayCandidates(c.Domain, maxCandidates: 2, now: now);
        Assert.Equal(g.Domain, overridden[0]);
    }

    [Fact]
    public void BlackHoleBreaker_TripsOnMissingReceipts_AndResetsOnValidReceipt()
    {
        var clock = DateTimeOffset.UtcNow;
        var a = new Node("a.example", () => clock);
        var b = new Node("b.example", () => clock);
        var e = new Node("e.example", () => clock);
        var c = new Node("c.example", () => clock);

        a.AddPeer(b);
        a.AddPeer(e);
        a.Table.MergeAnnouncement(RelayEnvelopeCrypto.SignRouteAnnouncement(b.Signer, b.Domain,
            [new(c.Domain, 1, [b.Domain, c.Domain])], TimeSpan.FromMinutes(5), clock), b.Domain, clock);
        a.Table.MergeAnnouncement(RelayEnvelopeCrypto.SignRouteAnnouncement(e.Signer, e.Domain,
            [new(c.Domain, 1, [e.Domain, c.Domain])], TimeSpan.FromMinutes(5), clock), e.Domain, clock);

        // b accepts 3 packets (202) and silently drops them.
        a.Table.RecordRelayAccepted(c.Domain, b.Domain, Guid.NewGuid(), clock);
        a.Table.RecordRelayAccepted(c.Domain, b.Domain, Guid.NewGuid(), clock);
        a.Table.RecordRelayAccepted(c.Domain, b.Domain, Guid.NewGuid(), clock);

        // Before grace period elapses -> breaker stays closed.
        clock = clock.AddSeconds(15);
        Assert.Equal(0, a.Table.SweepExpiredReceipts(clock));
        Assert.False(a.Table.IsRouteCircuitOpen(c.Domain, b.Domain, clock));

        // After grace period -> black-hole breaker trips on b, auto-rotating to e!
        clock = clock.AddSeconds(20);
        Assert.Equal(1, a.Table.SweepExpiredReceipts(clock));
        Assert.True(a.Table.IsRouteCircuitOpen(c.Domain, b.Domain, clock));

        var health = a.Table.GetHealthSnapshot(c.Domain, b.Domain, clock);
        Assert.True(health.IsCircuitOpen);
        Assert.Equal(3, health.ConsecutiveMissingReceipts);

        var candidates = a.Table.SelectRelayCandidates(c.Domain, maxCandidates: 2, now: clock);
        Assert.Equal([e.Domain], candidates);

        // Verify valid receipt clears pending missing count on a healthy route.
        var rId = Guid.NewGuid();
        a.Table.RecordRelayAccepted(c.Domain, e.Domain, rId, clock);
        Assert.True(a.Table.RecordRelayReceipt(rId, c.Domain, clock));
        Assert.Equal(0, a.Table.GetHealthSnapshot(c.Domain, e.Domain, clock).PendingReceiptCount);
        Assert.False(a.Table.RecordRelayReceipt(Guid.NewGuid(), c.Domain, clock));
    }
}
