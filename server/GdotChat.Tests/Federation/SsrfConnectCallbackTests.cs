using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Federation;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

/// <summary>
/// SEC-06: single-resolution SSRF guard in SocketsHttpHandler.ConnectCallback (DNS rebinding / TOCTOU),
/// hardened reserved ranges, per-peer AllowedCidrs, dynamic AllowPrivateAddresses, and FederationHttpClient integration.
/// </summary>
public sealed class SsrfConnectCallbackTests
{
    private sealed class MutableOptionsMonitor<T>(T value) : IOptionsMonitor<T>
    {
        public T CurrentValue { get; set; } = value;
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    /// <summary>Resolver that returns a different answer on each call (simulates a 0-TTL rebinding DNS server).</summary>
    private sealed class FlippingResolver(params string[] answers)
    {
        private int _calls;
        public int Calls => Volatile.Read(ref _calls);
        public Task<IPAddress[]> Resolve(string host, CancellationToken ct)
        {
            var i = Interlocked.Increment(ref _calls) - 1;
            var answer = answers[Math.Min(i, answers.Length - 1)];
            return Task.FromResult(new[] { IPAddress.Parse(answer) });
        }
    }

    /// <summary>Minimal real loopback HTTP/1.1 server that counts accepted TCP connections.</summary>
    private sealed class LoopbackHttpServer : IAsyncDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _loop;
        private int _connections;

        public LoopbackHttpServer()
        {
            _listener.Start();
            _loop = Task.Run(AcceptLoopAsync);
        }

        public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;
        public int Connections => Volatile.Read(ref _connections);

        private async Task AcceptLoopAsync()
        {
            while (!_cts.IsCancellationRequested)
            {
                TcpClient client;
                try { client = await _listener.AcceptTcpClientAsync(_cts.Token); }
                catch { return; }
                Interlocked.Increment(ref _connections);
                _ = Task.Run(async () =>
                {
                    using (client)
                    {
                        try
                        {
                            var stream = client.GetStream();
                            var buf = new byte[8192];
                            var sb = new StringBuilder();
                            while (!sb.ToString().Contains("\r\n\r\n"))
                            {
                                var n = await stream.ReadAsync(buf, _cts.Token);
                                if (n == 0) return;
                                sb.Append(Encoding.ASCII.GetString(buf, 0, n));
                            }
                            var body = "ok-sec06";
                            var resp = $"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n{body}";
                            await stream.WriteAsync(Encoding.ASCII.GetBytes(resp), _cts.Token);
                            await stream.FlushAsync(_cts.Token);
                        }
                        catch { /* test server: ignore */ }
                    }
                });
            }
        }

        public async ValueTask DisposeAsync()
        {
            _cts.Cancel();
            _listener.Stop();
            try { await _loop; } catch { }
            _cts.Dispose();
        }
    }

    private static HttpClient CreateGuardedClient(Func<bool> allowPrivate, Func<IReadOnlyList<string>?>? cidrs, Func<string, CancellationToken, Task<IPAddress[]>>? resolver)
    {
        var handler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            PooledConnectionLifetime = TimeSpan.Zero,
            ConnectCallback = SsrfGuard.CreateConnectCallback(allowPrivate, cidrs, resolver),
        };
        return new HttpClient(handler, disposeHandler: true) { Timeout = TimeSpan.FromSeconds(10) };
    }

    private static async Task<SsrfBlockedException> AssertSsrfBlockedAsync(Func<Task> act)
    {
        var ex = await Record.ExceptionAsync(act);
        Assert.NotNull(ex);
        Assert.True(FederationHttpClient.TryUnwrapSsrfBlocked(ex!, out var blocked), $"Expected SsrfBlockedException, got {ex}");
        return blocked!;
    }

    // ---------------- DNS rebinding / TOCTOU ----------------

    [Fact]
    public async Task ConnectCallback_RebindingDns_PublicThenMetadata_ResolvesOnce_AndNeverConnectsToPrivateIp()
    {
        await using var server = new LoopbackHttpServer();
        // Call 1 (the ONLY call ConnectCallback makes per connection) returns 169.254.169.254 here, preceded
        // by a separate pre-check call that saw a public IP: proves that a pre-check cannot be "won" by the attacker.
        var resolver = new FlippingResolver("203.0.113.50", "169.254.169.254");

        // Simulate the legacy "check" step consuming the first (public) answer.
        await SsrfGuard.ValidateUriAsync(new Uri($"http://rebind.sec06.test:{server.Port}/"), allowPrivateAddresses: false, dnsResolver: resolver.Resolve);
        Assert.Equal(1, resolver.Calls);

        using var client = CreateGuardedClient(() => false, null, resolver.Resolve);
        var blocked = await AssertSsrfBlockedAsync(() => client.GetAsync($"http://rebind.sec06.test:{server.Port}/latest/meta-data/"));
        Assert.Contains("169.254.169.254", blocked.Message);
        Assert.Equal(2, resolver.Calls); // exactly ONE resolution performed by ConnectCallback
        Assert.Equal(0, server.Connections);
    }

    [Fact]
    public async Task ConnectCallback_DnsReturnsLoopback_BlockedBeforeAnySocket_SingleResolution()
    {
        await using var server = new LoopbackHttpServer();
        var resolver = new FlippingResolver("127.0.0.1", "203.0.113.50");
        using var client = CreateGuardedClient(() => false, null, resolver.Resolve);

        await AssertSsrfBlockedAsync(() => client.GetAsync($"http://evil.sec06.test:{server.Port}/"));
        Assert.Equal(1, resolver.Calls);
        Assert.Equal(0, server.Connections);
    }

    [Fact]
    public async Task ConnectCallback_ResolverReturningMixedPublicAndPrivate_FailsClosed()
    {
        await using var server = new LoopbackHttpServer();
        var calls = 0;
        using var client = CreateGuardedClient(() => false, null, (_, _) =>
        {
            Interlocked.Increment(ref calls);
            return Task.FromResult(new[] { IPAddress.Parse("203.0.113.50"), IPAddress.Parse("10.0.0.5") });
        });
        await AssertSsrfBlockedAsync(() => client.GetAsync($"http://mixed.sec06.test:{server.Port}/"));
        Assert.Equal(1, calls);
        Assert.Equal(0, server.Connections);
    }

    // ---------------- Real loopback listener matrix ----------------

    [Fact]
    public async Task LoopbackListener_AllowPrivateFalse_IsBlocked_WithZeroConnections()
    {
        await using var server = new LoopbackHttpServer();
        using var client = CreateGuardedClient(() => false, () => Array.Empty<string>(), null);
        await AssertSsrfBlockedAsync(() => client.GetAsync($"http://127.0.0.1:{server.Port}/"));
        Assert.Equal(0, server.Connections);
    }

    [Fact]
    public async Task LoopbackListener_AllowPrivateTrue_NoCidrs_CompletesHttpRequest()
    {
        await using var server = new LoopbackHttpServer();
        using var client = CreateGuardedClient(() => true, () => Array.Empty<string>(), null);
        var resp = await client.GetAsync($"http://127.0.0.1:{server.Port}/");
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        Assert.Equal("ok-sec06", await resp.Content.ReadAsStringAsync());
        Assert.Equal(1, server.Connections);
    }

    [Fact]
    public async Task LoopbackListener_AllowPrivateTrue_NonMatchingCidr_IsBlocked_WithZeroConnections()
    {
        await using var server = new LoopbackHttpServer();
        using var client = CreateGuardedClient(() => true, () => new[] { "10.0.0.0/8" }, null);
        var blocked = await AssertSsrfBlockedAsync(() => client.GetAsync($"http://127.0.0.1:{server.Port}/"));
        Assert.Contains("AllowedCidrs", blocked.Message);
        Assert.Equal(0, server.Connections);
    }

    [Fact]
    public async Task LoopbackListener_AllowPrivateTrue_MatchingCidr_Succeeds_ViaHostnameResolvedOnce()
    {
        await using var server = new LoopbackHttpServer();
        var resolver = new FlippingResolver("127.0.0.1");
        using var client = CreateGuardedClient(() => true, () => new[] { "127.0.0.1/32" }, resolver.Resolve);
        var resp = await client.GetAsync($"http://peer.sec06.test:{server.Port}/");
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        Assert.Equal(1, resolver.Calls);
        Assert.Equal(1, server.Connections);
    }

    [Fact]
    public async Task LoopbackListener_MappedIpv6Answer_MatchesIpv4Cidr()
    {
        await using var server = new LoopbackHttpServer();
        using var client = CreateGuardedClient(() => true, () => new[] { "127.0.0.1" }, (_, _) =>
            Task.FromResult(new[] { IPAddress.Parse("::ffff:127.0.0.1") }));
        var resp = await client.GetAsync($"http://mapped.sec06.test:{server.Port}/");
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
    }

    [Fact]
    public async Task DynamicReload_AllowPrivateAndCidrs_TakeEffectOnNextConnection_WithoutNewHttpClient()
    {
        await using var server = new LoopbackHttpServer();
        var allowPrivate = false;
        IReadOnlyList<string> cidrs = Array.Empty<string>();
        using var client = CreateGuardedClient(() => allowPrivate, () => cidrs, null);
        var url = $"http://127.0.0.1:{server.Port}/";

        await AssertSsrfBlockedAsync(() => client.GetAsync(url));
        Assert.Equal(0, server.Connections);

        allowPrivate = true;
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync(url)).StatusCode);
        Assert.Equal(1, server.Connections);

        cidrs = new[] { "10.255.0.0/16" };
        await AssertSsrfBlockedAsync(() => client.GetAsync(url));
        Assert.Equal(1, server.Connections);

        cidrs = new[] { "127.0.0.0/8" };
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync(url)).StatusCode);
        Assert.Equal(2, server.Connections);
    }

    [Fact]
    public async Task ConnectCallback_AllValidatedIpsUnreachable_RethrowsSocketException_NotSsrf()
    {
        // Grab a free port and close it so the connect is refused.
        var probe = new TcpListener(IPAddress.Loopback, 0);
        probe.Start();
        var deadPort = ((IPEndPoint)probe.LocalEndpoint).Port;
        probe.Stop();

        using var client = CreateGuardedClient(() => true, null, null);
        var ex = await Record.ExceptionAsync(() => client.GetAsync($"http://127.0.0.1:{deadPort}/"));
        Assert.NotNull(ex);
        Assert.False(FederationHttpClient.TryUnwrapSsrfBlocked(ex!, out _));
        Assert.IsAssignableFrom<SocketException>(ex!.InnerException ?? ex);
    }

    // ---------------- Hardened ranges & CIDR parsing ----------------

    [Theory]
    [InlineData("64:ff9b::169.254.169.254")]
    [InlineData("64:ff9b::127.0.0.1")]
    [InlineData("64:ff9b:1::1")]
    [InlineData("198.18.0.1")]
    [InlineData("198.19.255.254")]
    [InlineData("192.0.0.1")]
    [InlineData("2001:db8::1")]
    [InlineData("::ffff:169.254.169.254")]
    [InlineData("::")]
    [InlineData("::1")]
    [InlineData("169.254.169.254")]
    [InlineData("100.64.0.1")]
    public void HardenedRanges_AreBlocked(string ip)
    {
        Assert.True(SsrfGuard.IsPrivateOrRestrictedAddress(IPAddress.Parse(ip)));
    }

    [Theory]
    [InlineData("203.0.113.50")]
    [InlineData("93.184.216.34")]
    [InlineData("198.20.0.1")]
    [InlineData("192.0.2.1")]
    [InlineData("2606:4700::1111")]
    public void PublicAddresses_AreNotBlocked(string ip)
    {
        Assert.False(SsrfGuard.IsPrivateOrRestrictedAddress(IPAddress.Parse(ip)));
    }

    [Theory]
    [InlineData("64:ff9b::169.254.169.254")]
    [InlineData("2001:db8::1")]
    [InlineData("198.18.0.1")]
    public async Task ResolveAndValidate_HostnameResolvingToHardenedRange_IsBlocked(string ip)
    {
        await Assert.ThrowsAsync<SsrfBlockedException>(() =>
            SsrfGuard.ResolveAndValidateAsync("nat64.sec06.test", false, null, (_, _) => Task.FromResult(new[] { IPAddress.Parse(ip) })));
    }

    [Theory]
    [InlineData("not-a-cidr")]
    [InlineData("10.0.0.0/99")]
    [InlineData("")]
    [InlineData("::1/129")]
    public async Task MalformedCidr_FailsClosed(string cidr)
    {
        await Assert.ThrowsAsync<SsrfBlockedException>(() =>
            SsrfGuard.ResolveAndValidateAsync("127.0.0.1", true, new[] { cidr }));
        await Assert.ThrowsAsync<SsrfBlockedException>(() =>
            SsrfGuard.ResolveAndValidateAsync("peer.sec06.test", true, new[] { "127.0.0.1/32", cidr },
                (_, _) => Task.FromResult(new[] { IPAddress.Loopback })));
    }

    [Fact]
    public async Task AllowedCidrs_AppliedEvenToLocalhostName_WhenAllowPrivateTrue()
    {
        await Assert.ThrowsAsync<SsrfBlockedException>(() =>
            SsrfGuard.ResolveAndValidateAsync("localhost", true, new[] { "10.0.0.0/8" },
                (_, _) => Task.FromResult(new[] { IPAddress.Loopback })));
        var ok = await SsrfGuard.ResolveAndValidateAsync("localhost", true, new[] { "127.0.0.1/32", "::1" },
            (_, _) => Task.FromResult(new[] { IPAddress.Loopback, IPAddress.IPv6Loopback }));
        Assert.Equal(2, ok.Length);
        await Assert.ThrowsAsync<SsrfBlockedException>(() =>
            SsrfGuard.ResolveAndValidateAsync("api.localhost", false, null, (_, _) => Task.FromResult(new[] { IPAddress.Parse("203.0.113.5") })));
    }

    [Theory]
    [InlineData("ftp://peer.example")]
    [InlineData("https://u:p@peer.example")]
    public void ValidateUriSyntax_RejectsUnsafeUris(string raw)
    {
        Assert.Throws<SsrfBlockedException>(() => SsrfGuard.ValidateUriSyntax(new Uri(raw)));
    }

    [Fact]
    public void ValidateUriSyntax_RejectsRelativeUri_AndAcceptsHttps()
    {
        Assert.Throws<SsrfBlockedException>(() => SsrfGuard.ValidateUriSyntax(new Uri("/relative", UriKind.Relative)));
        SsrfGuard.ValidateUriSyntax(new Uri("https://peer.example:8443/base"));
    }

    // ---------------- FederationHttpClient integration ----------------

    private static (FederationHttpClient Client, PeerCircuitBreaker Breaker, MutableOptionsMonitor<FederationOptions> Options, string PeerDomain)
        CreateFederationClient(string baseUrl, bool allowPrivate, List<string>? cidrs, Func<string, CancellationToken, Task<IPAddress[]>>? resolver)
    {
        var suffix = Convert.ToHexString(RandomNumberGenerator.GetBytes(3)).ToLowerInvariant();
        var peerDomain = $"peer-{suffix}.sec06.test";
        var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = $"home-{suffix}.sec06.test",
            AllowPrivateAddresses = allowPrivate,
            Peers = new List<FederationPeerConfig>
            {
                new()
                {
                    Domain = peerDomain,
                    BaseUrl = baseUrl,
                    PublicKeyBase64 = Convert.ToBase64String(peerSigner.PublicKey),
                    Enabled = true,
                    AllowedCidrs = cidrs ?? new List<string>(),
                },
            },
        };
        var monitor = new MutableOptionsMonitor<FederationOptions>(opts);
        var registry = new FederationPeerRegistry(monitor);
        var signer = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var breaker = new PeerCircuitBreaker(failureThreshold: 2, openDuration: TimeSpan.FromMinutes(5));
        var client = new FederationHttpClient(monitor, registry, signer, breaker, NullLogger<FederationHttpClient>.Instance, dnsResolver: resolver);
        return (client, breaker, monitor, peerDomain);
    }

    [Fact]
    public async Task FederationHttpClient_ConnectCallbackSsrfBlock_Returns403_AndDoesNotOpenCircuitBreaker()
    {
        await using var server = new LoopbackHttpServer();
        var resolver = new FlippingResolver("169.254.169.254");
        var (client, breaker, _, peer) = CreateFederationClient($"http://rebind.sec06.test:{server.Port}", false, null, resolver.Resolve);
        using (client)
        {
            for (var i = 0; i < 5; i++)
            {
                var res = await client.SendSignedAsync(peer, HttpMethod.Get, "/v1/s2s/users/bob");
                Assert.False(res.IsSuccess);
                Assert.Equal(403, res.StatusCode);
                Assert.Contains("169.254.169.254", res.ErrorMessage);
            }
            var bin = await client.SendSignedBinaryAsync(peer, HttpMethod.Get, "/v1/s2s/media/x");
            Assert.Equal(403, bin.StatusCode);

            Assert.False(breaker.IsOpen(peer));
            Assert.Equal(0, breaker.GetSnapshot(peer).ConsecutiveFailures);
            Assert.Equal(6, resolver.Calls); // one resolution per connection attempt, none in a pre-check
            Assert.Equal(0, server.Connections);
        }
    }

    [Fact]
    public async Task FederationHttpClient_AllowedCidrs_BlockThenAllow_AfterLiveConfigChange()
    {
        await using var server = new LoopbackHttpServer();
        var (client, breaker, monitor, peer) = CreateFederationClient($"http://127.0.0.1:{server.Port}", true, new List<string> { "10.255.0.0/16" }, null);
        using (client)
        {
            var blocked = await client.SendSignedAsync(peer, HttpMethod.Get, "/v1/s2s/users/bob");
            Assert.Equal(403, blocked.StatusCode);
            Assert.Equal(0, server.Connections);
            Assert.Equal(0, breaker.GetSnapshot(peer).ConsecutiveFailures);

            monitor.CurrentValue.Peers[0].AllowedCidrs = new List<string> { "127.0.0.1/32" };
            var ok = await client.SendSignedAsync(peer, HttpMethod.Get, "/v1/s2s/users/bob");
            Assert.True(ok.IsSuccess, ok.ErrorMessage);
            Assert.Equal(200, ok.StatusCode);
            Assert.Equal("ok-sec06", ok.ResponseBody);
            Assert.Equal(1, server.Connections);
        }
    }

    [Fact]
    public async Task FederationHttpClient_CustomHandler_StillEnforcesSsrfAndCidrsUpfront()
    {
        var suffix = Convert.ToHexString(RandomNumberGenerator.GetBytes(3)).ToLowerInvariant();
        var peerDomain = $"peer-{suffix}.sec06.test";
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = $"home-{suffix}.sec06.test",
            AllowPrivateAddresses = true,
            Peers = new List<FederationPeerConfig>
            {
                new() { Domain = peerDomain, BaseUrl = "http://127.0.0.1:9", PublicKeyBase64 = Convert.ToBase64String(new byte[32]), Enabled = true, AllowedCidrs = new List<string> { "10.0.0.0/8" } },
            },
        };
        var monitor = new MutableOptionsMonitor<FederationOptions>(opts);
        var handlerInvoked = 0;
        var breaker = new PeerCircuitBreaker();
        using var client = new FederationHttpClient(
            monitor, new FederationPeerRegistry(monitor), new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32)), breaker,
            NullLogger<FederationHttpClient>.Instance,
            _ => { Interlocked.Increment(ref handlerInvoked); return new HttpClientHandler(); });
        var res = await client.SendSignedAsync(peerDomain, HttpMethod.Get, "/v1/s2s/users/bob");
        Assert.Equal(403, res.StatusCode);
        Assert.Equal(0, handlerInvoked);
        Assert.Equal(0, breaker.GetSnapshot(peerDomain).ConsecutiveFailures);
    }
}
