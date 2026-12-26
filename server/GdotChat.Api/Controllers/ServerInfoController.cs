using GdotChat.Api.Security;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Api.Middleware;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.SealedSender;
using GdotChat.Application.Transparency;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Controllers;

/// <summary>
/// Round 4 &amp; 5: public server metadata endpoint used when adding/verifying a server profile,
/// fetching offline-signed pin-rotation statements, and discovering optional push/update support.
/// </summary>
[AllowAnonymous]
[ApiController]
[Route("v1/server")]
public sealed class ServerInfoController : ControllerBase
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private readonly ServerInfoOptions _server;
    private readonly IdentityOptions _identity;
    private readonly UpdatesOptions _updates;
    private readonly IPushDispatcher _pushDispatcher;
    private readonly IKtSigner _ktSigner;
    private readonly ISenderCertSigner _senderCertSigner;
    private readonly SealedSenderOptions _sealedSender;
    private readonly KtOptions _kt;
    private readonly IOptionsMonitor<FederationOptions>? _federation;
    private readonly string _minClientVersion;
    private readonly string _resolvedServerId;

    public ServerInfoController(
        IOptions<ServerInfoOptions> server,
        IOptions<IdentityOptions> identity,
        IOptions<UpdatesOptions> updates,
        IPushDispatcher pushDispatcher,
        IKtSigner ktSigner,
        ISenderCertSigner senderCertSigner,
        IOptions<SealedSenderOptions> sealedSender,
        IOptions<KtOptions> kt,
        IConfiguration config,
        IOptionsMonitor<FederationOptions>? federation = null)
    {
        _server = server.Value;
        _identity = identity.Value;
        _updates = updates.Value;
        _pushDispatcher = pushDispatcher;
        _ktSigner = ktSigner;
        _senderCertSigner = senderCertSigner;
        _sealedSender = sealedSender.Value;
        _kt = kt.Value;
        _federation = federation;
        _minClientVersion = ClientVersionGateMiddleware.ResolveMinVersion(config).Text;
        _resolvedServerId = ResolveServerId(_server.ServerId, _ktSigner.PublicKey);
    }

    public sealed record SignedPinRotationDto(string Statement, string SignerSpki, string Signature);
    public sealed record KtWitnessInfoDto(string Id, string PublicKey);

    public sealed record ServerInfoDto(
        string ServerId,
        string Name,
        string MinClientVersion,
        string KtPublicKey,
        string LoginOrigin,
        IReadOnlyList<SignedPinRotationDto> PinRotations,
        IReadOnlyList<string> CaPins,
        bool PushFcmConfigured,
        bool UpdatesAvailable,
        bool SealedSender = false,
        string? SenderCertPublicKey = null,
        IReadOnlyList<KtWitnessInfoDto>? KtWitnesses = null,
        int KtWitnessQuorum = 0,
        string? LibSignalTrustRootPublicKey = null,
        bool FederationEnabled = false,
        string? ServerDomain = null,
        string? PrivacyPolicyUrl = null,
        string? TermsUrl = null,
        string? OperatorContact = null);

    [TrustBoundaryContract(CallerAuthn = BoundaryCheck.PublicMetadata, GuardTest = "ServerInfo_AllowsExplicitZeroQuorumForIntranet", Reason = "Public server capability and pinning metadata.")]
    [HttpGet("info")]
    public ActionResult<ServerInfoDto> GetInfo()
    {
        var rotations = LoadRotations();
        var caPins = (_server.CaPins ?? [])
            .Where(p => !string.IsNullOrWhiteSpace(p))
            .Take(8)
            .ToList();

        var updatesAvailable = !string.IsNullOrWhiteSpace(_updates.Directory)
            && Directory.Exists(_updates.Directory);

        var validWitnesses = (_kt.Witnesses ?? [])
            .Where(w => !string.IsNullOrWhiteSpace(w.Id) && !string.IsNullOrWhiteSpace(w.PublicKey))
            .Select(w => new KtWitnessInfoDto(w.Id.Trim(), w.PublicKey.Trim()))
            .Take(16)
            .ToList();
        var witnessQuorum = Math.Clamp(_kt.WitnessQuorum ?? validWitnesses.Count, 0, validWitnesses.Count);

        return Ok(new ServerInfoDto(
            ServerId: _resolvedServerId,
            Name: string.IsNullOrWhiteSpace(_server.Name) ? "Gdot Server" : _server.Name.Trim(),
            MinClientVersion: _minClientVersion,
            KtPublicKey: Convert.ToBase64String(_ktSigner.PublicKey),
            LoginOrigin: _identity.LoginOrigin ?? string.Empty,
            PinRotations: rotations,
            CaPins: caPins,
            PushFcmConfigured: _pushDispatcher.IsConfigured,
            UpdatesAvailable: updatesAvailable,
            SealedSender: _sealedSender.Enabled,
            SenderCertPublicKey: _sealedSender.Enabled ? Convert.ToBase64String(_senderCertSigner.PublicKey) : null,
            KtWitnesses: validWitnesses,
            KtWitnessQuorum: witnessQuorum,
            LibSignalTrustRootPublicKey: _sealedSender.Enabled
                ? Convert.ToBase64String(_senderCertSigner.LibSignalTrustRootPublicKey)
                : null,
            FederationEnabled: _federation?.CurrentValue.Enabled ?? false,
            ServerDomain: (_federation?.CurrentValue.Enabled == true && FederationDomain.TryNormalize(_federation.CurrentValue.ServerDomain, out var fedDom)) ? fedDom : null,
            PrivacyPolicyUrl: SanitizeHttpsUrl(_server.PrivacyPolicyUrl),
            TermsUrl: SanitizeHttpsUrl(_server.TermsUrl),
            OperatorContact: SanitizeOperatorContact(_server.OperatorContact)));
    }

    private List<SignedPinRotationDto> LoadRotations()
    {
        var list = new List<SignedPinRotationDto>();
        if (_server.PinRotations is { Count: > 0 })
        {
            foreach (var r in _server.PinRotations)
            {
                if (!string.IsNullOrWhiteSpace(r.Statement)
                    && !string.IsNullOrWhiteSpace(r.SignerSpki)
                    && !string.IsNullOrWhiteSpace(r.Signature))
                {
                    list.Add(new SignedPinRotationDto(r.Statement, r.SignerSpki, r.Signature));
                }
            }
        }

        if (!string.IsNullOrWhiteSpace(_server.PinRotationsPath) && System.IO.File.Exists(_server.PinRotationsPath))
        {
            try
            {
                var json = System.IO.File.ReadAllText(_server.PinRotationsPath);
                var fromFile = JsonSerializer.Deserialize<List<SignedPinRotationOption>>(json, JsonOpts);
                if (fromFile is not null)
                {
                    foreach (var r in fromFile)
                    {
                        if (!string.IsNullOrWhiteSpace(r.Statement)
                            && !string.IsNullOrWhiteSpace(r.SignerSpki)
                            && !string.IsNullOrWhiteSpace(r.Signature))
                        {
                            list.Add(new SignedPinRotationDto(r.Statement, r.SignerSpki, r.Signature));
                        }
                    }
                }
            }
            catch (JsonException)
            {
                // Ignore malformed operator rotation file rather than crashing /v1/server/info.
            }
        }

        return list.Take(32).ToList();
    }

    public static string? SanitizeHttpsUrl(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var trimmed = raw.Trim();
        if (trimmed.Length > 500 || trimmed.Any(char.IsControl)) return null;
        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri)) return null;
        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) return null;
        if (string.IsNullOrEmpty(uri.Host) || !string.IsNullOrEmpty(uri.UserInfo)) return null;
        return trimmed;
    }

    public static string? SanitizeOperatorContact(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var trimmed = raw.Trim();
        if (trimmed.Length > 200 || trimmed.Any(char.IsControl)) return null;
        if (trimmed.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase))
        {
            var addr = trimmed[7..];
            return addr.Contains('@') && !addr.Any(char.IsWhiteSpace) && addr.IndexOf('.') > addr.IndexOf('@') ? trimmed : null;
        }
        var colonIdx = trimmed.IndexOf(':');
        if (colonIdx > 0 && trimmed[..colonIdx].All(c => char.IsLetterOrDigit(c) || c is '+' or '.' or '-'))
        {
            return SanitizeHttpsUrl(trimmed);
        }
        return trimmed;
    }

    public static string ResolveServerId(string? configured, byte[] ktPublicKey)
    {
        if (!string.IsNullOrWhiteSpace(configured))
            return configured.Trim().ToLowerInvariant();

        // Deterministic RFC 4122-shaped UUID derived from "gdot/server-id/v1" || ktPublicKey.
        var prefix = Encoding.UTF8.GetBytes("gdot/server-id/v1");
        var buf = new byte[prefix.Length + ktPublicKey.Length];
        Buffer.BlockCopy(prefix, 0, buf, 0, prefix.Length);
        Buffer.BlockCopy(ktPublicKey, 0, buf, prefix.Length, ktPublicKey.Length);
        var hash = SHA256.HashData(buf);
        var bytes = hash[..16];
        bytes[6] = (byte)((bytes[6] & 0x0F) | 0x50);
        bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
        return new Guid(bytes).ToString("D");
    }
}
