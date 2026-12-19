using System.Collections.Concurrent;
using System.Net;
using System.Security.Claims;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Hubs;
using GdotChat.Infrastructure.Push;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using StackExchange.Redis;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-04 tests for SignalROptions, optional Redis backplane single-node default,
/// and RedisDeviceConnectionTerminator cross-node disconnect pub/sub behavior.
/// </summary>
[Collection("Integration")]
public sealed class SignalRRedisBackplaneTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public SignalRRedisBackplaneTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public void SignalROptions_DefaultsAndChannelPrefixNormalization()
    {
        var defaults = new SignalROptions();
        Assert.False(defaults.HasRedisBackplane);
        Assert.Equal("gdotchat", defaults.GetNormalizedChannelPrefix());

        defaults.RedisConnectionString = "   ";
        Assert.False(defaults.HasRedisBackplane);

        defaults.RedisConnectionString = "127.0.0.1:6379";
        Assert.True(defaults.HasRedisBackplane);

        defaults.RedisChannelPrefix = "  ";
        Assert.Equal("gdotchat", defaults.GetNormalizedChannelPrefix());

        defaults.RedisChannelPrefix = "  prod-eu  ";
        Assert.Equal("prod-eu", defaults.GetNormalizedChannelPrefix());
    }

    [Fact]
    public void DefaultHost_BootsCleanlyWithoutRedis_UsesLocalRegistryAndPostgresPushStore()
    {
        var terminator = _factory.Services.GetRequiredService<IDeviceConnectionTerminator>();
        Assert.IsType<DeviceConnectionRegistry>(terminator);

        var pushStore = _factory.Services.GetRequiredService<IPushTokenStore>();
        Assert.IsType<PostgresPushTokenStore>(pushStore);
    }

    [Fact]
    public async Task RedisDeviceConnectionTerminator_DisconnectsLocalPublishesAndRelaysToRemoteNode()
    {
        var bus = new InMemoryRedisPubSubBus();
        var regA = new DeviceConnectionRegistry();
        var regB = new DeviceConnectionRegistry();

        var nodeA = new RedisDeviceConnectionTerminator(
            regA,
            bus.CreateSubscriber(),
            "gdotchat",
            "node-a",
            NullLogger<RedisDeviceConnectionTerminator>.Instance);
        var nodeB = new RedisDeviceConnectionTerminator(
            regB,
            bus.CreateSubscriber(),
            "gdotchat",
            "node-b",
            NullLogger<RedisDeviceConnectionTerminator>.Instance);

        await nodeA.StartAsync(CancellationToken.None);
        await nodeB.StartAsync(CancellationToken.None);

        var targetDevice = Guid.NewGuid();
        var otherDevice = Guid.NewGuid();

        var connA = new FakeHubCallerContext("conn-a");
        var connB = new FakeHubCallerContext("conn-b");
        var connOther = new FakeHubCallerContext("conn-other");

        regA.Add(targetDevice.ToString(), connA);
        regB.Add(targetDevice.ToString(), connB);
        regB.Add(otherDevice.ToString(), connOther);

        var abortedLocal = nodeA.DisconnectDevice(targetDevice);

        // Local node aborted immediately and published exactly one message.
        Assert.Equal(1, abortedLocal);
        Assert.Equal(1, connA.AbortCount);
        Assert.Equal(0, regA.CountFor(targetDevice));

        Assert.Single(bus.Published);
        Assert.Equal("gdotchat:device-disconnect", bus.Published[0].Channel.ToString());
        Assert.Equal($"node-a:{targetDevice:D}", bus.Published[0].Message.ToString());

        // Remote node B received the broadcast and aborted its local connection (without re-publishing).
        Assert.Equal(1, connB.AbortCount);
        Assert.Equal(0, regB.CountFor(targetDevice));
        Assert.Single(bus.Published);

        // Unrelated device on node B was untouched.
        Assert.Equal(0, connOther.AbortCount);
        Assert.Equal(1, regB.CountFor(otherDevice));

        await nodeA.StopAsync(CancellationToken.None);
        await nodeB.StopAsync(CancellationToken.None);
    }

    [Fact]
    public async Task RedisDeviceConnectionTerminator_IgnoresSelfOriginatedMessages()
    {
        var bus = new InMemoryRedisPubSubBus();
        var regA = new DeviceConnectionRegistry();
        var nodeA = new RedisDeviceConnectionTerminator(
            regA,
            bus.CreateSubscriber(),
            "custom",
            "node-a",
            NullLogger<RedisDeviceConnectionTerminator>.Instance);

        await nodeA.StartAsync(CancellationToken.None);

        var deviceId = Guid.NewGuid();
        var conn = new FakeHubCallerContext("conn-1");
        regA.Add(deviceId.ToString(), conn);

        // Simulate a self-originated message arriving from Redis on node-a.
        bus.Deliver(RedisChannel.Literal("custom:device-disconnect"), $"node-a:{deviceId:D}");

        Assert.Equal(0, conn.AbortCount);
        Assert.Equal(1, regA.CountFor(deviceId));

        await nodeA.StopAsync(CancellationToken.None);
    }

    [Fact]
    public void RedisDeviceConnectionTerminator_SwallowsPublishExceptionsAndStillDisconnectsLocal()
    {
        var reg = new DeviceConnectionRegistry();
        var terminator = new RedisDeviceConnectionTerminator(
            reg,
            new ThrowingSubscriber(),
            "gdotchat",
            "node-a",
            NullLogger<RedisDeviceConnectionTerminator>.Instance);

        var deviceId = Guid.NewGuid();
        var conn = new FakeHubCallerContext("conn-local");
        reg.Add(deviceId.ToString(), conn);

        var aborted = terminator.DisconnectDevice(deviceId);

        Assert.Equal(1, aborted);
        Assert.Equal(1, conn.AbortCount);
        Assert.Equal(0, reg.CountFor(deviceId));
    }

    private sealed class FakeHubCallerContext : HubCallerContext
    {
        public FakeHubCallerContext(string connectionId) => ConnectionId = connectionId;
        public int AbortCount { get; private set; }
        public override string ConnectionId { get; }
        public override string? UserIdentifier => null;
        public override ClaimsPrincipal? User => null;
        public override IDictionary<object, object?> Items { get; } = new Dictionary<object, object?>();
        public override IFeatureCollection Features => new FeatureCollection();
        public override CancellationToken ConnectionAborted => CancellationToken.None;
        public override void Abort() => AbortCount++;
    }

    private sealed class InMemoryRedisPubSubBus
    {
        private readonly ConcurrentDictionary<string, List<Action<RedisChannel, RedisValue>>> _handlers = new();
        public List<(RedisChannel Channel, RedisValue Message)> Published { get; } = [];

        public ISubscriber CreateSubscriber() => new InMemorySubscriber(this);

        public void Subscribe(RedisChannel channel, Action<RedisChannel, RedisValue> handler)
        {
            var list = _handlers.GetOrAdd(channel.ToString(), _ => []);
            lock (list) list.Add(handler);
        }

        public void Unsubscribe(RedisChannel channel, Action<RedisChannel, RedisValue> handler)
        {
            if (_handlers.TryGetValue(channel.ToString(), out var list))
            {
                lock (list) list.Remove(handler);
            }
        }

        public long Publish(RedisChannel channel, RedisValue message)
        {
            Published.Add((channel, message));
            return Deliver(channel, message);
        }

        public long Deliver(RedisChannel channel, RedisValue message)
        {
            if (!_handlers.TryGetValue(channel.ToString(), out var list))
                return 0;

            Action<RedisChannel, RedisValue>[] snapshot;
            lock (list) snapshot = list.ToArray();
            foreach (var h in snapshot)
                h(channel, message);
            return snapshot.Length;
        }
    }

    private sealed class InMemorySubscriber : BaseNoOpSubscriber
    {
        private readonly InMemoryRedisPubSubBus _bus;
        public InMemorySubscriber(InMemoryRedisPubSubBus bus) => _bus = bus;

        public override Task SubscribeAsync(RedisChannel channel, Action<RedisChannel, RedisValue> handler, CommandFlags flags = CommandFlags.None)
        {
            _bus.Subscribe(channel, handler);
            return Task.CompletedTask;
        }

        public override Task UnsubscribeAsync(RedisChannel channel, Action<RedisChannel, RedisValue>? handler = null, CommandFlags flags = CommandFlags.None)
        {
            if (handler is not null) _bus.Unsubscribe(channel, handler);
            return Task.CompletedTask;
        }

        public override long Publish(RedisChannel channel, RedisValue message, CommandFlags flags = CommandFlags.None) =>
            _bus.Publish(channel, message);
    }

    private sealed class ThrowingSubscriber : BaseNoOpSubscriber
    {
        public override long Publish(RedisChannel channel, RedisValue message, CommandFlags flags = CommandFlags.None) =>
            throw new RedisConnectionException(ConnectionFailureType.UnableToConnect, "simulated redis outage");
    }

    private abstract class BaseNoOpSubscriber : ISubscriber
    {
        public IConnectionMultiplexer Multiplexer => throw new NotImplementedException();
        public TimeSpan Ping(CommandFlags flags = CommandFlags.None) => throw new NotImplementedException();
        public Task<TimeSpan> PingAsync(CommandFlags flags = CommandFlags.None) => throw new NotImplementedException();
        public bool TryWait(Task task) => throw new NotImplementedException();
        public void Wait(Task task) => throw new NotImplementedException();
        public T Wait<T>(Task<T> task) => throw new NotImplementedException();
        public void WaitAll(params Task[] tasks) => throw new NotImplementedException();
        public EndPoint? IdentifyEndpoint(RedisChannel channel, CommandFlags flags = CommandFlags.None) => null;
        public Task<EndPoint?> IdentifyEndpointAsync(RedisChannel channel, CommandFlags flags = CommandFlags.None) => Task.FromResult<EndPoint?>(null);
        public bool IsConnected(RedisChannel channel = default) => true;
        public virtual long Publish(RedisChannel channel, RedisValue message, CommandFlags flags = CommandFlags.None) => 0;
        public Task<long> PublishAsync(RedisChannel channel, RedisValue message, CommandFlags flags = CommandFlags.None) => Task.FromResult(Publish(channel, message, flags));
        public void Subscribe(RedisChannel channel, Action<RedisChannel, RedisValue> handler, CommandFlags flags = CommandFlags.None) => throw new NotImplementedException();
        public ChannelMessageQueue Subscribe(RedisChannel channel, CommandFlags flags = CommandFlags.None) => throw new NotImplementedException();
        public virtual Task SubscribeAsync(RedisChannel channel, Action<RedisChannel, RedisValue> handler, CommandFlags flags = CommandFlags.None) => Task.CompletedTask;
        public Task<ChannelMessageQueue> SubscribeAsync(RedisChannel channel, CommandFlags flags = CommandFlags.None) => throw new NotImplementedException();
        public EndPoint? SubscribedEndpoint(RedisChannel channel) => null;
        public void Unsubscribe(RedisChannel channel, Action<RedisChannel, RedisValue>? handler = null, CommandFlags flags = CommandFlags.None) { }
        public void UnsubscribeAll(CommandFlags flags = CommandFlags.None) { }
        public Task UnsubscribeAllAsync(CommandFlags flags = CommandFlags.None) => Task.CompletedTask;
        public virtual Task UnsubscribeAsync(RedisChannel channel, Action<RedisChannel, RedisValue>? handler = null, CommandFlags flags = CommandFlags.None) => Task.CompletedTask;
    }
}
