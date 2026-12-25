using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Security;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Security;

public sealed class BoundedSecurityRateLimitersTests
{
    private sealed class ManualTimeProvider : TimeProvider
    {
        private readonly object _lock = new();
        private DateTimeOffset _now = new(2026, 12, 25, 12, 0, 0, TimeSpan.Zero);
        private readonly List<ManualTimer> _timers = [];

        public override DateTimeOffset GetUtcNow()
        {
            lock (_lock) return _now;
        }

        public void Advance(TimeSpan delta)
        {
            List<ManualTimer> due;
            lock (_lock)
            {
                _now = _now.Add(delta);
                due = _timers.Where(t => !t.Disposed && t.NextFire <= _now).ToList();
                foreach (var t in due)
                    t.AdvanceAfterFire(_now);
            }
            foreach (var t in due)
                t.Fire();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            lock (_lock)
            {
                var timer = new ManualTimer(callback, state, _now + dueTime, period);
                _timers.Add(timer);
                return timer;
            }
        }

        private sealed class ManualTimer : ITimer
        {
            private readonly TimerCallback _callback;
            private readonly object? _state;
            private TimeSpan _period;
            public DateTimeOffset NextFire { get; private set; }
            public bool Disposed { get; private set; }

            public ManualTimer(TimerCallback callback, object? state, DateTimeOffset nextFire, TimeSpan period)
            {
                _callback = callback;
                _state = state;
                NextFire = nextFire;
                _period = period;
            }

            public void AdvanceAfterFire(DateTimeOffset now)
            {
                NextFire = _period == Timeout.InfiniteTimeSpan ? DateTimeOffset.MaxValue : now + _period;
            }

            public void Fire()
            {
                if (!Disposed) _callback(_state);
            }

            public bool Change(TimeSpan dueTime, TimeSpan period)
            {
                NextFire = dueTime == Timeout.InfiniteTimeSpan ? DateTimeOffset.MaxValue : DateTimeOffset.UtcNow + dueTime;
                _period = period;
                return true;
            }

            public void Dispose() => Disposed = true;
            public ValueTask DisposeAsync()
            {
                Dispose();
                return ValueTask.CompletedTask;
            }
        }
    }

    private static IOptions<RateLimitOptions> Opts(Action<RateLimitOptions>? configure = null)
    {
        var o = new RateLimitOptions();
        configure?.Invoke(o);
        return Options.Create(o);
    }

    [Fact]
    public void AllFourLimiters_EnforceConfiguredLimits_ProvideRetryAfter_AndResetAfterWindow()
    {
        var clock = new ManualTimeProvider();

        using var prekey = new PartitionedPreKeyBundleRateLimiter(Opts(o =>
        {
            o.PreKeyFetchCallerPermitLimit = 2;
            o.PreKeyFetchCallerWindowSeconds = 60;
            o.PreKeyFetchTargetPermitLimit = 3;
            o.PreKeyFetchTargetWindowSeconds = 60;
        }), clock);
        var u = Guid.NewGuid();
        var d = Guid.NewGuid();
        Assert.True(prekey.TryAcquire("caller-1", u, d, out _));
        Assert.True(prekey.TryAcquire("caller-1", u, d, out _));
        Assert.False(prekey.TryAcquire("caller-1", u, d, out var pkRa));
        Assert.InRange(pkRa.TotalSeconds, 1, 60);
        // Independent caller still consumes the shared target budget.
        Assert.True(prekey.TryAcquire("caller-2", u, d, out _));
        Assert.False(prekey.TryAcquire("caller-3", u, d, out var pkTargetRa));
        Assert.InRange(pkTargetRa.TotalSeconds, 1, 60);

        using var reset = new PartitionedSessionResetRateLimiter(Opts(o =>
        {
            o.SessionResetPermitLimit = 2;
            o.SessionResetWindowSeconds = 3600;
        }), clock);
        var cDev = Guid.NewGuid();
        var tDev = Guid.NewGuid();
        Assert.True(reset.TryAcquire(cDev, tDev, out _));
        Assert.True(reset.TryAcquire(cDev, tDev, out _));
        Assert.False(reset.TryAcquire(cDev, tDev, out var srRa));
        Assert.InRange(srRa.TotalSeconds, 1, 3600);
        Assert.True(reset.TryAcquire(Guid.NewGuid(), tDev, out _));

        using var login = new PartitionedLoginChallengeRateLimiter(Opts(o =>
        {
            o.LoginChallengePermitLimit = 2;
            o.LoginChallengeWindowSeconds = 900;
        }), clock);
        var loginDev = Guid.NewGuid();
        Assert.True(login.TryAcquire(loginDev, out _));
        Assert.True(login.TryAcquire(loginDev, out _));
        Assert.False(login.TryAcquire(loginDev, out var lcRa));
        Assert.InRange(lcRa.TotalSeconds, 1, 900);

        using var sealedLim = new PartitionedSealedRecipientRateLimiter(Opts(o =>
        {
            o.SealedSendRecipientPermitLimit = 2;
            o.SealedSendRecipientWindowSeconds = 60;
        }), clock);
        var recipDev = Guid.NewGuid();
        Assert.True(sealedLim.TryAcquire(recipDev, out _));
        Assert.True(sealedLim.TryAcquire(recipDev, out _));
        Assert.False(sealedLim.TryAcquire(recipDev, out var slRa));
        Assert.InRange(slRa.TotalSeconds, 1, 60);

        // Advancing past window allows fresh permits again.
        clock.Advance(TimeSpan.FromSeconds(61));
        Assert.True(sealedLim.TryAcquire(recipDev, out _));
        Assert.True(prekey.TryAcquire("caller-1", u, d, out _));
    }

    [Fact]
    public void AllFourLimiters_StayStrictlyBounded_Under50kUniqueRandomIds()
    {
        const int cap = 512;
        const int flood = 50_000;
        var clock = new ManualTimeProvider();
        var options = Opts(o =>
        {
            o.LimiterMaxPartitions = cap;
            o.PreKeyFetchCallerPermitLimit = 10;
            o.PreKeyFetchTargetPermitLimit = 10;
            o.SessionResetPermitLimit = 10;
            o.LoginChallengePermitLimit = 10;
            o.SealedSendRecipientPermitLimit = 10;
        });

        using var prekey = new PartitionedPreKeyBundleRateLimiter(options, clock);
        using var reset = new PartitionedSessionResetRateLimiter(options, clock);
        using var login = new PartitionedLoginChallengeRateLimiter(options, clock);
        using var sealedLim = new PartitionedSealedRecipientRateLimiter(options, clock);

        for (var i = 0; i < flood; i++)
        {
            var g1 = Guid.NewGuid();
            var g2 = Guid.NewGuid();
            prekey.TryAcquire($"c-{i}", g1, g2, out _);
            reset.TryAcquire(g1, g2, out _);
            login.TryAcquire(g1, out _);
            sealedLim.TryAcquire(g1, out _);
        }

        Assert.InRange(prekey.ActiveCallerPartitions, 1, cap);
        Assert.InRange(prekey.ActiveTargetPartitions, 1, cap);
        Assert.InRange(reset.ActivePartitions, 1, cap);
        Assert.InRange(login.ActivePartitions, 1, cap);
        Assert.InRange(sealedLim.ActivePartitions, 1, cap);
    }

    [Fact]
    public void IdlePartitions_AreEvictedByTimerSweep_AfterIdleTimeout()
    {
        var clock = new ManualTimeProvider();
        var options = Opts(o =>
        {
            o.LimiterIdleTimeoutSeconds = 30;
            o.PreKeyFetchCallerWindowSeconds = 60;
            o.PreKeyFetchTargetWindowSeconds = 60;
            o.SessionResetWindowSeconds = 3600;
            o.LoginChallengeWindowSeconds = 900;
            o.SealedSendRecipientWindowSeconds = 60;
        });

        using var prekey = new PartitionedPreKeyBundleRateLimiter(options, clock);
        using var reset = new PartitionedSessionResetRateLimiter(options, clock);
        using var login = new PartitionedLoginChallengeRateLimiter(options, clock);
        using var sealedLim = new PartitionedSealedRecipientRateLimiter(options, clock);

        for (var i = 0; i < 25; i++)
        {
            var u = Guid.NewGuid();
            var d = Guid.NewGuid();
            prekey.TryAcquire($"u-{i}", u, d, out _);
            reset.TryAcquire(u, d, out _);
            login.TryAcquire(d, out _);
            sealedLim.TryAcquire(d, out _);
        }

        Assert.Equal(25, prekey.ActiveCallerPartitions);
        Assert.Equal(25, prekey.ActiveTargetPartitions);
        Assert.Equal(25, reset.ActivePartitions);
        Assert.Equal(25, login.ActivePartitions);
        Assert.Equal(25, sealedLim.ActivePartitions);

        // Advance past idle timeout; timer sweep evicts all idle partitions.
        clock.Advance(TimeSpan.FromSeconds(31));

        Assert.Equal(0, prekey.ActiveCallerPartitions);
        Assert.Equal(0, prekey.ActiveTargetPartitions);
        Assert.Equal(0, reset.ActivePartitions);
        Assert.Equal(0, login.ActivePartitions);
        Assert.Equal(0, sealedLim.ActivePartitions);
    }

    [Fact]
    public void PreKeyLimiter_ZeroPermitLimit_RejectsWithoutAllocatingState()
    {
        var clock = new ManualTimeProvider();
        using var prekey = new PartitionedPreKeyBundleRateLimiter(Opts(o =>
        {
            o.PreKeyFetchCallerPermitLimit = 0;
            o.PreKeyFetchTargetPermitLimit = 0;
        }), clock);

        Assert.False(prekey.TryAcquire("caller", Guid.NewGuid(), Guid.NewGuid(), out var ra));
        Assert.True(ra >= TimeSpan.FromSeconds(1));
        Assert.Equal(0, prekey.ActiveCallerPartitions);
        Assert.Equal(0, prekey.ActiveTargetPartitions);
    }

    [Collection("RateLimit")]
    public sealed class PreKeyBundleEndpointIntegrationTests
    {
        private readonly RateLimitedWebApplicationFactory _factory;

        public PreKeyBundleEndpointIntegrationTests(RateLimitedWebApplicationFactory factory) =>
            _factory = factory;

        [Fact]
        public async Task UnknownTargets_Return404_CreateZeroTargetLimiterState_AndStillEnforceCallerLimitWithRetryAfter()
        {
            using var host = _factory.WithWebHostBuilder(b =>
            {
                b.UseSetting("RateLimits:PreKeyFetchCallerPermitLimit", "2");
                b.UseSetting("RateLimits:PreKeyFetchCallerWindowSeconds", "60");
                b.UseSetting("RateLimits:PreKeyFetchTargetPermitLimit", "5");
                b.UseSetting("RateLimits:PreKeyFetchTargetWindowSeconds", "60");
                b.UseSetting("RateLimits:AuthRefreshPermitLimit", int.MaxValue.ToString());
            });

            using var client = host.CreateClient();
            var caller = await client.RegisterAsync();
            using var callerClient = host.CreateClient();
            callerClient.SetBearer(caller.AccessToken);

            var limiter = (PartitionedPreKeyBundleRateLimiter)host.Services.GetRequiredService<IPreKeyBundleRateLimiter>();
            Assert.Equal(0, limiter.ActiveTargetPartitions);

            // Two probes to random nonexistent user/device IDs return 404 with identical error body.
            var r1 = await callerClient.GetAsync($"/v1/users/{Guid.NewGuid()}/devices/{Guid.NewGuid()}/prekey-bundle");
            var r2 = await callerClient.GetAsync($"/v1/users/{Guid.NewGuid()}/devices/{Guid.NewGuid()}/prekey-bundle");
            Assert.Equal(HttpStatusCode.NotFound, r1.StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, r2.StatusCode);
            Assert.Equal(0, limiter.ActiveTargetPartitions);

            // Third probe hits the per-caller ASP.NET Core [EnableRateLimiting("prekey-fetch")] policy with Retry-After.
            var r3 = await callerClient.GetAsync($"/v1/users/{Guid.NewGuid()}/devices/{Guid.NewGuid()}/prekey-bundle");
            Assert.Equal(HttpStatusCode.TooManyRequests, r3.StatusCode);
            Assert.True(r3.Headers.TryGetValues("Retry-After", out var values));
            Assert.True(int.TryParse(values.First(), out var retryAfterSeconds) && retryAfterSeconds >= 1);
            Assert.Equal(0, limiter.ActiveTargetPartitions);
        }

        [Fact]
        public async Task PerTargetLimit_Returns429WithRetryAfter_ForValidTarget()
        {
            using var host = _factory.WithWebHostBuilder(b =>
            {
                b.UseSetting("RateLimits:PreKeyFetchCallerPermitLimit", "100");
                b.UseSetting("RateLimits:PreKeyFetchTargetPermitLimit", "1");
                b.UseSetting("RateLimits:PreKeyFetchTargetWindowSeconds", "60");
                b.UseSetting("RateLimits:AuthRefreshPermitLimit", int.MaxValue.ToString());
            });

            using var client = host.CreateClient();
            var target = await client.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 10));
            var caller = await client.RegisterAsync();
            using var callerClient = host.CreateClient();
            callerClient.SetBearer(caller.AccessToken);

            var path = $"/v1/users/{target.UserId}/devices/{target.DeviceId}/prekey-bundle";
            Assert.Equal(HttpStatusCode.OK, (await callerClient.GetAsync(path)).StatusCode);

            var limited = await callerClient.GetAsync(path);
            Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
            Assert.True(limited.Headers.TryGetValues("Retry-After", out var values));
            Assert.True(int.TryParse(values.First(), out var retryAfterSeconds) && retryAfterSeconds >= 1);
        }

        [Fact]
        public async Task SessionReset_UnknownTarget_Returns404_AndCreatesZeroLimiterState()
        {
            using var host = _factory.WithWebHostBuilder(b =>
            {
                b.UseSetting("RateLimits:SessionResetPermitLimit", "1");
                b.UseSetting("RateLimits:SessionResetWindowSeconds", "3600");
                b.UseSetting("RateLimits:AuthRefreshPermitLimit", int.MaxValue.ToString());
            });

            using var client = host.CreateClient();
            var caller = await client.RegisterAsync();
            using var callerClient = host.CreateClient();
            callerClient.SetBearer(caller.AccessToken);

            var limiter = (PartitionedSessionResetRateLimiter)host.Services.GetRequiredService<ISessionResetRateLimiter>();
            Assert.Equal(0, limiter.ActivePartitions);

            var resp = await callerClient.PostAsJsonAsync("/v1/session-resets", new { targetDeviceId = Guid.NewGuid() });
            Assert.Equal(HttpStatusCode.NotFound, resp.StatusCode);
            Assert.Equal(0, limiter.ActivePartitions);
        }
    }
}
