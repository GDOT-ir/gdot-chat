using System.Net;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Federation;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

public sealed class S2SAuthAndSecurityTests
{
    private sealed class StaticOptionsMonitor<T>(T value) : IOptionsMonitor<T>
    {
        public T CurrentValue => value;
        public T Get(string? name) => value;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    private static (Ed25519FederationSigner Signer, string PubB64) CreateSigner()
    {
        var seed = RandomNumberGenerator.GetBytes(32);
        var signer = new Ed25519FederationSigner(seed);
        return (signer, Convert.ToBase64String(signer.PublicKey));
    }

    private static (FederationOptions Opts, FederationPeerRegistry Registry, S2SRequestVerifier Verifier, Ed25519FederationSigner PeerSigner)
        CreatePair(int rateLimit = 300, Func<DateTimeOffset>? clock = null)
    {
        var (peerSigner, peerPub) = CreateSigner();
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "server-b.example",
            ClockSkewSeconds = 60,
            DefaultPeerRateLimitPerMinute = rateLimit,
            Peers =
            [
                new FederationPeerConfig
                {
                    Domain = "server-a.example",
                    BaseUrl = "https://server-a.example",
                    PublicKeyBase64 = peerPub,
                    Enabled = true,
                    MaxRequestsPerMinute = rateLimit,
                },
            ],
        };
        var registry = new FederationPeerRegistry(new StaticOptionsMonitor<FederationOptions>(opts));
        var verifier = new S2SRequestVerifier(registry, new BoundedS2SNonceCache(), new PeerRateLimiter(), clock);
        return (opts, registry, verifier, peerSigner);
    }

    [Fact]
    public void SignAndVerify_ValidRequest_Succeeds()
    {
        var now = DateTimeOffset.UtcNow;
        var (opts, _, verifier, peerSigner) = CreatePair(clock: () => now);
        using (peerSigner)
        {
            var body = Encoding.UTF8.GetBytes("{\"hello\":\"world\"}");
            var signed = S2SRequestSigner.Sign(peerSigner, "POST", "/v1/s2s/messages", body, "server-a.example", "server-b.example", now);

            var res = verifier.Verify(
                opts, "POST", "/v1/s2s/messages", body,
                signed.OriginDomain, signed.DestinationDomain,
                signed.TimestampMs.ToString(), signed.Nonce, signed.SignatureBase64);

            Assert.True(res.IsValid);
            Assert.Equal("server-a.example", res.AuthenticatedOriginDomain);
        }
    }

    [Fact]
    public void Verify_RejectsBodyTamper_PathTamper_AndDestinationMismatch()
    {
        var now = DateTimeOffset.UtcNow;
        var (opts, _, verifier, peerSigner) = CreatePair(clock: () => now);
        using (peerSigner)
        {
            var body = Encoding.UTF8.GetBytes("{\"amount\":1}");
            var signed = S2SRequestSigner.Sign(peerSigner, "POST", "/v1/s2s/messages", body, "server-a.example", "server-b.example", now);

            var tamperedBody = verifier.Verify(
                opts, "POST", "/v1/s2s/messages", Encoding.UTF8.GetBytes("{\"amount\":9}"),
                signed.OriginDomain, signed.DestinationDomain,
                signed.TimestampMs.ToString(), signed.Nonce, signed.SignatureBase64);
            Assert.False(tamperedBody.IsValid);
            Assert.Equal(401, tamperedBody.HttpStatusCode);

            var tamperedPath = verifier.Verify(
                opts, "POST", "/v1/s2s/other", body,
                signed.OriginDomain, signed.DestinationDomain,
                signed.TimestampMs.ToString(), signed.Nonce, signed.SignatureBase64);
            Assert.False(tamperedPath.IsValid);
            Assert.Equal(401, tamperedPath.HttpStatusCode);

            var wrongDest = verifier.Verify(
                opts, "POST", "/v1/s2s/messages", body,
                signed.OriginDomain, "server-c.example",
                signed.TimestampMs.ToString(), signed.Nonce, signed.SignatureBase64);
            Assert.False(wrongDest.IsValid);
            Assert.Equal(403, wrongDest.HttpStatusCode);
        }
    }

    [Fact]
    public void Verify_RejectsClockSkew_AndNonceReplay()
    {
        var now = DateTimeOffset.UtcNow;
        var (opts, _, verifier, peerSigner) = CreatePair(clock: () => now);
        using (peerSigner)
        {
            // Outside +-60s skew window
            var stale = S2SRequestSigner.Sign(peerSigner, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty, "server-a.example", "server-b.example", now.AddSeconds(-120));
            var staleRes = verifier.Verify(opts, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty,
                stale.OriginDomain, stale.DestinationDomain, stale.TimestampMs.ToString(), stale.Nonce, stale.SignatureBase64);
            Assert.False(staleRes.IsValid);
            Assert.Equal("TIMESTAMP_SKEW", staleRes.ErrorCode);

            // Nonce replay: first succeeds, second rejected
            var fresh = S2SRequestSigner.Sign(peerSigner, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty, "server-a.example", "server-b.example", now);
            var first = verifier.Verify(opts, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty,
                fresh.OriginDomain, fresh.DestinationDomain, fresh.TimestampMs.ToString(), fresh.Nonce, fresh.SignatureBase64);
            Assert.True(first.IsValid);

            var replay = verifier.Verify(opts, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty,
                fresh.OriginDomain, fresh.DestinationDomain, fresh.TimestampMs.ToString(), fresh.Nonce, fresh.SignatureBase64);
            Assert.False(replay.IsValid);
            Assert.Equal(401, replay.HttpStatusCode);
            Assert.Equal("NONCE_REPLAY", replay.ErrorCode);
        }
    }

    [Fact]
    public void Verify_EnforcesAllowList_Revocation_DisabledMode_AndRateLimiting()
    {
        var now = DateTimeOffset.UtcNow;
        var (opts, registry, verifier, peerSigner) = CreatePair(rateLimit: 2, clock: () => now);
        using (peerSigner)
        {
            // Revoking peer blocks immediately with 403
            registry.RevokePeer("server-a.example");
            var sRevoked = S2SRequestSigner.Sign(peerSigner, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty, "server-a.example", "server-b.example", now);
            var rRevoked = verifier.Verify(opts, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty,
                sRevoked.OriginDomain, sRevoked.DestinationDomain, sRevoked.TimestampMs.ToString(), sRevoked.Nonce, sRevoked.SignatureBase64);
            Assert.False(rRevoked.IsValid);
            Assert.Equal(403, rRevoked.HttpStatusCode);

            // Restoring peer allows up to rate limit (2/min), then 429
            registry.RestorePeer("server-a.example");
            for (var i = 0; i < 2; i++)
            {
                var s = S2SRequestSigner.Sign(peerSigner, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty, "server-a.example", "server-b.example", now);
                var r = verifier.Verify(opts, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty,
                    s.OriginDomain, s.DestinationDomain, s.TimestampMs.ToString(), s.Nonce, s.SignatureBase64);
                Assert.True(r.IsValid);
            }

            var sThird = S2SRequestSigner.Sign(peerSigner, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty, "server-a.example", "server-b.example", now);
            var rThird = verifier.Verify(opts, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty,
                sThird.OriginDomain, sThird.DestinationDomain, sThird.TimestampMs.ToString(), sThird.Nonce, sThird.SignatureBase64);
            Assert.False(rThird.IsValid);
            Assert.Equal(429, rThird.HttpStatusCode);

            // Disabled federation returns 404
            opts.Enabled = false;
            var rDisabled = verifier.Verify(opts, "GET", "/v1/s2s/users/bob", ReadOnlySpan<byte>.Empty,
                sThird.OriginDomain, sThird.DestinationDomain, sThird.TimestampMs.ToString(), sThird.Nonce, sThird.SignatureBase64);
            Assert.False(rDisabled.IsValid);
            Assert.Equal(404, rDisabled.HttpStatusCode);
        }
    }

    [Theory]
    [InlineData("http://127.0.0.1:5066")]
    [InlineData("https://localhost:8443")]
    [InlineData("http://10.0.0.5")]
    [InlineData("http://172.16.0.1")]
    [InlineData("http://192.168.1.10")]
    [InlineData("http://169.254.169.254/latest/meta-data/")]
    [InlineData("http://[::1]:5066")]
    [InlineData("http://[fc00::1]")]
    [InlineData("file:///etc/passwd")]
    [InlineData("https://user:pass@public.example")]
    public async Task SsrfGuard_BlocksPrivateAndUnsafeUris_WhenAllowPrivateFalse(string rawUri)
    {
        var uri = new Uri(rawUri);
        await Assert.ThrowsAsync<SsrfBlockedException>(() =>
            SsrfGuard.ValidateUriAsync(uri, allowPrivateAddresses: false));
    }

    [Fact]
    public async Task SsrfGuard_AllowsPrivateWhenExplicitlyEnabled_AndAllowsPublicDnsResolution()
    {
        await SsrfGuard.ValidateUriAsync(new Uri("http://127.0.0.1:5066"), allowPrivateAddresses: true);
        await SsrfGuard.ValidateUriAsync(
            new Uri("https://peer.example"),
            allowPrivateAddresses: false,
            dnsResolver: (_, _) => Task.FromResult(new[] { IPAddress.Parse("93.184.216.34") }));

        await Assert.ThrowsAsync<SsrfBlockedException>(() =>
            SsrfGuard.ValidateUriAsync(
                new Uri("https://evil-rebind.example"),
                allowPrivateAddresses: false,
                dnsResolver: (_, _) => Task.FromResult(new[] { IPAddress.Parse("169.254.169.254") })));
    }

    [Fact]
    public void CircuitBreaker_OpensAfterThreshold_AndClosesAfterCooldownAndSuccess()
    {
        var now = DateTimeOffset.UtcNow;
        var cb = new PeerCircuitBreaker(failureThreshold: 3, openDuration: TimeSpan.FromSeconds(30), clock: () => now);

        Assert.False(cb.IsOpen("peer.example"));
        cb.RecordFailure("peer.example", "timeout");
        cb.RecordFailure("peer.example", "timeout");
        Assert.False(cb.IsOpen("peer.example"));

        cb.RecordFailure("peer.example", "timeout");
        Assert.True(cb.IsOpen("peer.example"));

        // After cooldown, half-open allows probe
        now = now.AddSeconds(31);
        Assert.False(cb.IsOpen("peer.example"));
        cb.RecordSuccess("peer.example");
        var snap = cb.GetSnapshot("peer.example");
        Assert.Equal("closed", snap.State);
        Assert.Equal(0, snap.ConsecutiveFailures);
    }
}
