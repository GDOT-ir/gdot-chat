using System.Text.Json;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// D-04 Option A+: periodically publishes Ed25519-signed path-vector route announcements
/// to direct peers that have <c>AllowRelayTransit = true</c>.
/// Complete no-op when <c>Federation:Enabled</c> or <c>Federation:Relay:Enabled</c> is false.
/// </summary>
public sealed class MeshRouteGossipWorker : BackgroundService
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly IFederationPeerRegistry _peerRegistry;
    private readonly IFederationSigner _signer;
    private readonly IMeshRoutingTable _routingTable;
    private readonly IFederationHttpClient _httpClient;
    private readonly ILogger<MeshRouteGossipWorker> _logger;

    public MeshRouteGossipWorker(
        IOptionsMonitor<FederationOptions> options,
        IFederationPeerRegistry peerRegistry,
        IFederationSigner signer,
        IMeshRoutingTable routingTable,
        IFederationHttpClient httpClient,
        ILogger<MeshRouteGossipWorker> logger)
    {
        _options = options;
        _peerRegistry = peerRegistry;
        _signer = signer;
        _routingTable = routingTable;
        _httpClient = httpClient;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var opts = _options.CurrentValue;
            if (!opts.Enabled || !opts.Relay.Enabled || !_signer.IsConfigured)
            {
                _logger.LogDebug("MeshRouteGossipWorker idle because federation relay is disabled.");
                return;
            }

            try
            {
                await PublishOnceAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Unhandled error in MeshRouteGossipWorker.");
            }

            var delay = TimeSpan.FromSeconds(opts.Relay.EffectiveGossipIntervalSeconds);
            try
            {
                await Task.Delay(delay, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    /// <summary>Publishes one signed route announcement round to all relay-enabled direct peers.</summary>
    public async Task<int> PublishOnceAsync(CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled || !opts.Relay.Enabled || !_signer.IsConfigured)
            return 0;

        var transitPeers = _peerRegistry.GetEnabledPeers()
            .Where(p => p.AllowRelayTransit)
            .ToList();

        if (transitPeers.Count == 0)
            return 0;

        var announcement = _routingTable.BuildSignedAnnouncement(_signer);
        var json = JsonSerializer.Serialize(announcement, JsonOptions);
        var published = 0;

        foreach (var peer in transitPeers)
        {
            if (ct.IsCancellationRequested) break;
            if (!FederationDomain.TryNormalize(peer.Domain, out var peerDomain)) continue;

            var res = await _httpClient.SendSignedAsync(
                peerDomain,
                HttpMethod.Post,
                "/v1/s2s/routes",
                json,
                ct: ct);

            if (res.IsSuccess)
                published++;
            else
                _logger.LogDebug("Route announcement to {Peer} returned {Status}: {Error}", peerDomain, res.StatusCode, res.ErrorMessage);
        }

        return published;
    }
}
