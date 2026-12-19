using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using StackExchange.Redis;

namespace GdotChat.Infrastructure.Hubs;

/// <summary>
/// PERF-04: wraps <see cref="DeviceConnectionRegistry"/> with a Redis pub/sub bridge so that
/// logging out or revoking a device on one API node immediately aborts its SignalR connections
/// on every other node sharing the backplane.
/// </summary>
public sealed class RedisDeviceConnectionTerminator : IDeviceConnectionTerminator, IHostedService
{
    private readonly DeviceConnectionRegistry _localRegistry;
    private readonly ISubscriber _subscriber;
    private readonly RedisChannel _channel;
    private readonly string _nodeId;
    private readonly ILogger<RedisDeviceConnectionTerminator> _logger;
    private Action<RedisChannel, RedisValue>? _handler;

    public RedisDeviceConnectionTerminator(
        DeviceConnectionRegistry localRegistry,
        IConnectionMultiplexer multiplexer,
        IOptions<SignalROptions> options,
        ILogger<RedisDeviceConnectionTerminator> logger)
        : this(
            localRegistry,
            multiplexer.GetSubscriber(),
            options.Value.GetNormalizedChannelPrefix(),
            Guid.NewGuid().ToString("N"),
            logger)
    {
    }

    public RedisDeviceConnectionTerminator(
        DeviceConnectionRegistry localRegistry,
        ISubscriber subscriber,
        string channelPrefix,
        string nodeId,
        ILogger<RedisDeviceConnectionTerminator> logger)
    {
        _localRegistry = localRegistry;
        _subscriber = subscriber;
        var normalizedPrefix = string.IsNullOrWhiteSpace(channelPrefix)
            ? SignalROptions.DefaultRedisChannelPrefix
            : channelPrefix.Trim();
        _channel = RedisChannel.Literal($"{normalizedPrefix}:device-disconnect");
        _nodeId = string.IsNullOrWhiteSpace(nodeId) ? Guid.NewGuid().ToString("N") : nodeId.Trim();
        _logger = logger;
    }

    public RedisChannel Channel => _channel;
    public string NodeId => _nodeId;

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        _handler = HandleMessage;
        try
        {
            await _subscriber.SubscribeAsync(_channel, _handler);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(
                ex,
                "Failed to subscribe to Redis device-disconnect channel {Channel}; local disconnects still apply.",
                _channel);
        }
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        if (_handler is null)
            return;

        try
        {
            await _subscriber.UnsubscribeAsync(_channel, _handler);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Error unsubscribing from Redis device-disconnect channel {Channel}.", _channel);
        }
    }

    public int DisconnectDevice(Guid deviceId)
    {
        var aborted = _localRegistry.DisconnectDevice(deviceId);

        try
        {
            var payload = $"{_nodeId}:{deviceId:D}";
            _subscriber.Publish(_channel, payload, CommandFlags.FireAndForget);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(
                ex,
                "Failed to broadcast device disconnect for {DeviceId} to Redis channel {Channel}.",
                deviceId,
                _channel);
        }

        return aborted;
    }

    private void HandleMessage(RedisChannel _, RedisValue value)
    {
        if (value.IsNullOrEmpty)
            return;

        var raw = value.ToString();
        var sep = raw.IndexOf(':');
        if (sep <= 0 || sep >= raw.Length - 1)
            return;

        var originNodeId = raw[..sep];
        if (string.Equals(originNodeId, _nodeId, StringComparison.Ordinal))
            return;

        if (Guid.TryParse(raw.AsSpan(sep + 1), out var deviceId))
            _localRegistry.DisconnectDevice(deviceId);
    }
}
