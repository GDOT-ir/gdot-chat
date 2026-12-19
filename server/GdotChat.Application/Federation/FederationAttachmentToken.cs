using System.Security.Cryptography;
using System.Text;

namespace GdotChat.Application.Federation;

/// <summary>
/// Round 9 Phase 9b: deterministic, unforgeable 32-byte capability token bound to
/// (server federation signing key, attachmentId). Carried inside E2EE messages so a
/// remote recipient's home server can stream-proxy encrypted .genc bytes over
/// <c>GET /v1/s2s/attachments/{attachmentId}</c> without exposing MinIO or recipient identity.
/// </summary>
public static class FederationAttachmentToken
{
    public const string HeaderName = "X-Gdot-Download-Token";
    private const string DomainPrefix = "gdot/fed-att-tok/v1|";

    public static string Compute(IFederationSigner signer, Guid attachmentId)
    {
        if (!signer.IsConfigured)
            throw new InvalidOperationException("Federation signer is not configured.");

        var msg = Encoding.UTF8.GetBytes(DomainPrefix + attachmentId.ToString("N"));
        var sig = signer.Sign(msg);
        var digest = SHA256.HashData(sig);
        return Convert.ToBase64String(digest)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }

    public static bool Verify(IFederationSigner signer, Guid attachmentId, string? candidateToken)
    {
        if (!signer.IsConfigured || string.IsNullOrWhiteSpace(candidateToken))
            return false;

        var expected = Compute(signer, attachmentId);
        var expectedBytes = Encoding.UTF8.GetBytes(expected);
        var actualBytes = Encoding.UTF8.GetBytes(candidateToken.Trim());
        if (expectedBytes.Length != actualBytes.Length)
            return false;

        return CryptographicOperations.FixedTimeEquals(expectedBytes, actualBytes);
    }
}
