using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Api.Services;

/// <summary>
/// SEC-88 Option A: In non-Development/Testing environments, every enabled federation peer
/// MUST carry a valid pinned 32-byte Ed25519 KtPublicKey (Base64). Development and Testing
/// remain permissive so local/test harnesses can run without pre-pinned KT keys.
/// </summary>
public sealed class FederationOptionsValidator : IValidateOptions<FederationOptions>
{
    public const int ExpectedKtPublicKeyBytes = 32;

    private readonly IHostEnvironment _environment;

    public FederationOptionsValidator(IHostEnvironment environment)
    {
        _environment = environment;
    }

    public ValidateOptionsResult Validate(string? name, FederationOptions options)
    {
        if (!options.Enabled)
            return ValidateOptionsResult.Success;

        if (_environment.IsDevelopment() || _environment.IsEnvironment("Testing"))
            return ValidateOptionsResult.Success;

        var errors = new List<string>();
        if (options.Peers is not null)
        {
            for (var i = 0; i < options.Peers.Count; i++)
            {
                var peer = options.Peers[i];
                if (peer is null || !peer.Enabled)
                    continue;

                var label = string.IsNullOrWhiteSpace(peer.Domain) ? $"index {i}" : peer.Domain;
                if (string.IsNullOrWhiteSpace(peer.KtPublicKey))
                {
                    errors.Add($"Federation:Peers:{i}:KtPublicKey ({label}) is required when Federation:Enabled is true outside Development/Testing.");
                    continue;
                }

                byte[] decoded;
                try
                {
                    decoded = Convert.FromBase64String(peer.KtPublicKey.Trim());
                }
                catch (FormatException)
                {
                    errors.Add($"Federation:Peers:{i}:KtPublicKey ({label}) must be valid Base64.");
                    continue;
                }

                if (decoded.Length != ExpectedKtPublicKeyBytes)
                {
                    errors.Add($"Federation:Peers:{i}:KtPublicKey ({label}) must decode to {ExpectedKtPublicKeyBytes} bytes (got {decoded.Length}).");
                }
            }
        }

        return errors.Count == 0
            ? ValidateOptionsResult.Success
            : ValidateOptionsResult.Fail(errors);
    }
}
