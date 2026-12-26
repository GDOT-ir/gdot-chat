using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Application.SealedSender;
using GdotChat.Application.Transparency;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Round 9: Federation discovery metadata for out-of-band operator key pinning and client verification.
/// </summary>
[AllowAnonymous]
[ApiController]
public sealed class WellKnownFederationController : ControllerBase
{
    private readonly IOptionsMonitor<FederationOptions> _federation;
    private readonly ServerInfoOptions _server;
    private readonly SealedSenderOptions _sealedSender;
    private readonly KtOptions _kt;
    private readonly IFederationSigner _federationSigner;
    private readonly IKtSigner _ktSigner;
    private readonly ISenderCertSigner _senderCertSigner;
    private readonly IFederationRelayEncryptionKey _relayEncryptionKey;

    public WellKnownFederationController(
        IOptionsMonitor<FederationOptions> federation,
        IOptions<ServerInfoOptions> server,
        IOptions<SealedSenderOptions> sealedSender,
        IOptions<KtOptions> kt,
        IFederationSigner federationSigner,
        IKtSigner ktSigner,
        ISenderCertSigner senderCertSigner,
        IFederationRelayEncryptionKey? relayEncryptionKey = null)
    {
        _federation = federation;
        _server = server.Value;
        _sealedSender = sealedSender.Value;
        _kt = kt.Value;
        _federationSigner = federationSigner;
        _ktSigner = ktSigner;
        _senderCertSigner = senderCertSigner;
        _relayEncryptionKey = relayEncryptionKey ?? new DisabledFederationRelayEncryptionKey();
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Public federation discovery metadata.")]
    [HttpGet(".well-known/gdot-federation")]
    public ActionResult<FederationServerInfoDto> GetWellKnown()
    {
        var fed = _federation.CurrentValue;
        if (!fed.Enabled)
            return NotFound(new { error = "FEDERATION_DISABLED", message = "Federation is disabled on this server." });
        return Ok(BuildInfo(fed));
    }

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "Sec81_AllCrossTrustEndpointsAndRelayedRoutes_HaveValidContracts", Reason = "Public federation discovery metadata.")]
    [HttpGet("v1/federation/info")]
    public ActionResult<FederationServerInfoDto> GetInfo()
    {
        var fed = _federation.CurrentValue;
        return Ok(BuildInfo(fed));
    }

    internal FederationServerInfoDto BuildInfo(FederationOptions fed)
    {
        var serverId = ServerInfoController.ResolveServerId(_server.ServerId, _ktSigner.PublicKey);
        var caPins = (_server.CaPins ?? [])
            .Where(p => !string.IsNullOrWhiteSpace(p))
            .Take(8)
            .ToList();

        var validWitnesses = (_kt.Witnesses ?? [])
            .Where(w => !string.IsNullOrWhiteSpace(w.Id) && !string.IsNullOrWhiteSpace(w.PublicKey))
            .Select(w => new FederationWitnessDto(w.Id.Trim(), w.PublicKey.Trim()))
            .Take(16)
            .ToList();
        var witnessQuorum = Math.Clamp(_kt.WitnessQuorum ?? validWitnesses.Count, 0, validWitnesses.Count);

        var normalizedDomain = FederationDomain.TryNormalize(fed.ServerDomain, out var d) ? d : string.Empty;

        return new FederationServerInfoDto(
            ProtocolVersion: 1,
            Enabled: fed.Enabled,
            ServerDomain: normalizedDomain,
            ServerId: serverId,
            FederationPublicKey: _federationSigner.IsConfigured ? Convert.ToBase64String(_federationSigner.PublicKey) : string.Empty,
            KtPublicKey: Convert.ToBase64String(_ktSigner.PublicKey),
            SenderCertPublicKey: _sealedSender.Enabled && _senderCertSigner.PublicKey.Length > 0
                ? Convert.ToBase64String(_senderCertSigner.PublicKey)
                : null,
            LibSignalTrustRootPublicKey: _sealedSender.Enabled && _senderCertSigner.LibSignalTrustRootPublicKey.Length > 0
                ? Convert.ToBase64String(_senderCertSigner.LibSignalTrustRootPublicKey)
                : null,
            KtWitnesses: validWitnesses,
            KtWitnessQuorum: witnessQuorum,
            CaPins: caPins,
            RelayEncryptionPublicKey: fed.Enabled && _relayEncryptionKey.IsConfigured ? Convert.ToBase64String(_relayEncryptionKey.PublicKey) : null);
    }
}
