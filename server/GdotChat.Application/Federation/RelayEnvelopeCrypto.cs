using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using NSec.Cryptography;

namespace GdotChat.Application.Federation;

public sealed record RelayOpenResult(
    bool IsValid,
    int HttpStatusCode,
    string? ErrorCode,
    string? ErrorMessage,
    RelayInnerEnvelope? Inner = null)
{
    public static RelayOpenResult Fail(int status, string code, string message) =>
        new(false, status, code, message);
}

/// <summary>
/// D-04 Option A+: cryptographic framing for destination-encrypted S2S relay envelopes,
/// signed delivery receipts, and signed path-vector route announcements.
/// </summary>
public static partial class RelayEnvelopeCrypto
{
    public const string OriginSignatureDomain = "relay-origin-v1";
    public const string ReceiptSignatureDomain = "relay-receipt-v1";
    public const string RouteSignatureDomain = "s2s-routes-v1";
    public const string AadDomain = "relay-aad-v1";
    public const string RelayReceiptTargetPath = "/v1/s2s/relay/receipt";

    internal static readonly byte[] AeadHkdfInfo = Encoding.UTF8.GetBytes("gdot-s2s-relay-aead-v1");

    public static readonly int[] PaddingBuckets = [2048, 8192, 32768, 131072, 524288];
    public const int MaxInnerFrameBytes = 768 * 1024;
    private const int GcmNonceBytes = 12;
    private const int GcmTagBytes = 16;
    private const int LengthPrefixBytes = 4;

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    [GeneratedRegex(@"^/v1/s2s/groups/[0-9a-fA-F-]{36}/(messages|sync)$", RegexOptions.Compiled)]
    private static partial Regex GroupTargetPathRegex();

    public static bool IsAllowedTargetPath(string? targetPath)
    {
        if (string.IsNullOrWhiteSpace(targetPath)) return false;
        var path = targetPath.Trim();
        if (string.Equals(path, "/v1/s2s/messages", StringComparison.Ordinal))
            return true;
        if (string.Equals(path, RelayReceiptTargetPath, StringComparison.Ordinal))
            return true;

        var m = GroupTargetPathRegex().Match(path);
        return m.Success && Guid.TryParseExact(path.AsSpan("/v1/s2s/groups/".Length, 36), "D", out _);
    }

    public static int SelectBucketSize(int frameLength)
    {
        foreach (var bucket in PaddingBuckets)
        {
            if (frameLength <= bucket) return bucket;
        }
        if (frameLength > MaxInnerFrameBytes)
            throw new ArgumentException($"Relay inner envelope exceeds max framed size ({MaxInnerFrameBytes} bytes).");
        const int step = 65536;
        return ((frameLength + step - 1) / step) * step;
    }

    public static byte[] PadFrame(ReadOnlySpan<byte> jsonBytes)
    {
        var unpaddedLen = LengthPrefixBytes + jsonBytes.Length;
        var bucketSize = SelectBucketSize(unpaddedLen);
        var padded = new byte[bucketSize];
        BinaryPrimitives.WriteUInt32BigEndian(padded.AsSpan(0, LengthPrefixBytes), (uint)jsonBytes.Length);
        jsonBytes.CopyTo(padded.AsSpan(LengthPrefixBytes));
        return padded;
    }

    public static bool TryUnpadFrame(ReadOnlySpan<byte> padded, out byte[] jsonBytes)
    {
        jsonBytes = Array.Empty<byte>();
        if (padded.Length < LengthPrefixBytes) return false;

        var declaredLen = BinaryPrimitives.ReadUInt32BigEndian(padded[..LengthPrefixBytes]);
        if (declaredLen == 0 || declaredLen > MaxInnerFrameBytes) return false;

        var end = LengthPrefixBytes + (int)declaredLen;
        if (end > padded.Length) return false;

        byte acc = 0;
        for (var i = end; i < padded.Length; i++)
            acc |= padded[i];
        if (acc != 0) return false;

        jsonBytes = padded.Slice(LengthPrefixBytes, (int)declaredLen).ToArray();
        return true;
    }

    public static byte[] BuildAad(Guid relayId, string destinationDomain, DateTimeOffset expiresAtUtc)
    {
        var normDest = FederationDomain.NormalizeOrThrow(destinationDomain, nameof(destinationDomain));
        var str = string.Join('|',
            AadDomain,
            relayId.ToString("N"),
            normDest,
            expiresAtUtc.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture));
        return Encoding.UTF8.GetBytes(str);
    }

    public static byte[] BuildOriginCanonicalBytes(
        Guid relayId,
        string originDomain,
        string destinationDomain,
        string targetPath,
        string payloadJson,
        DateTimeOffset issuedAtUtc,
        DateTimeOffset expiresAtUtc)
    {
        var payloadHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(payloadJson))).ToLowerInvariant();
        var str = string.Join('|',
            OriginSignatureDomain,
            relayId.ToString("N"),
            FederationDomain.NormalizeOrThrow(originDomain, nameof(originDomain)),
            FederationDomain.NormalizeOrThrow(destinationDomain, nameof(destinationDomain)),
            targetPath.Trim(),
            payloadHash,
            issuedAtUtc.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture),
            expiresAtUtc.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture));
        return Encoding.UTF8.GetBytes(str);
    }

    public static byte[] BuildReceiptCanonicalBytes(Guid relayId, string destinationDomain, DateTimeOffset deliveredAtUtc)
    {
        var str = string.Join('|',
            ReceiptSignatureDomain,
            relayId.ToString("N"),
            FederationDomain.NormalizeOrThrow(destinationDomain, nameof(destinationDomain)),
            deliveredAtUtc.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture));
        return Encoding.UTF8.GetBytes(str);
    }

    public static byte[] BuildRouteAnnouncementCanonicalBytes(
        string announcerDomain,
        DateTimeOffset issuedAtUtc,
        DateTimeOffset expiresAtUtc,
        IReadOnlyList<S2SRouteEntryDto> routes)
    {
        var sorted = routes
            .OrderBy(r => r.DestinationDomain, StringComparer.Ordinal)
            .ThenBy(r => r.HopCount)
            .ThenBy(r => string.Join('>', r.PathDomains), StringComparer.Ordinal)
            .Select(r => $"{r.DestinationDomain}:{r.HopCount}:{string.Join('>', r.PathDomains)}");

        var str = string.Join('|',
            RouteSignatureDomain,
            FederationDomain.NormalizeOrThrow(announcerDomain, nameof(announcerDomain)),
            issuedAtUtc.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture),
            expiresAtUtc.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture),
            string.Join(';', sorted));
        return Encoding.UTF8.GetBytes(str);
    }

    public static RelayOuterEnvelope Seal(
        IFederationSigner originSigner,
        string originDomain,
        string destinationDomain,
        string destinationRelayEncryptionPublicKeyBase64,
        string targetPath,
        string payloadJson,
        int maxHops,
        TimeSpan ttl,
        Guid? relayId = null,
        DateTimeOffset? now = null)
    {
        if (!originSigner.IsConfigured)
            throw new InvalidOperationException("Federation origin signer is not configured.");
        if (!IsAllowedTargetPath(targetPath))
            throw new ArgumentException($"Target path '{targetPath}' is not allowed in relay envelopes.", nameof(targetPath));

        var normOrigin = FederationDomain.NormalizeOrThrow(originDomain, nameof(originDomain));
        var normDest = FederationDomain.NormalizeOrThrow(destinationDomain, nameof(destinationDomain));
        var destPubBytes = DecodeKey32(destinationRelayEncryptionPublicKeyBase64, nameof(destinationRelayEncryptionPublicKeyBase64));

        var id = relayId ?? Guid.NewGuid();
        var issued = now ?? DateTimeOffset.UtcNow;
        var expires = issued.Add(ttl);
        var clampedMaxHops = Math.Clamp(maxHops, 1, FederationRelayOptions.AbsoluteMaxHopsCap);

        var originCanonical = BuildOriginCanonicalBytes(id, normOrigin, normDest, targetPath, payloadJson, issued, expires);
        var originSig = originSigner.Sign(originCanonical);

        var inner = new RelayInnerEnvelope(
            OriginDomain: normOrigin,
            TargetPath: targetPath.Trim(),
            PayloadJson: payloadJson,
            IssuedAtUtc: issued,
            OriginSignatureBase64: Convert.ToBase64String(originSig));

        var innerJsonBytes = JsonSerializer.SerializeToUtf8Bytes(inner, JsonOptions);
        var paddedPlaintext = PadFrame(innerJsonBytes);

        using var ephKey = Key.Create(KeyAgreementAlgorithm.X25519);
        var ephPubBytes = ephKey.PublicKey.Export(KeyBlobFormat.RawPublicKey);
        var destPub = NSec.Cryptography.PublicKey.Import(KeyAgreementAlgorithm.X25519, destPubBytes, KeyBlobFormat.RawPublicKey);
        using var shared = KeyAgreementAlgorithm.X25519.Agree(ephKey, destPub)
            ?? throw new CryptographicException("X25519 key agreement failed for destination relay key.");

        var aesKey = KeyDerivationAlgorithm.HkdfSha256.DeriveBytes(shared, ephPubBytes, AeadHkdfInfo, 32);
        var nonce = new byte[GcmNonceBytes];
        RandomNumberGenerator.Fill(nonce);
        var aad = BuildAad(id, normDest, expires);
        var ciphertextWithTag = new byte[paddedPlaintext.Length + GcmTagBytes];

        try
        {
            using var gcm = new AesGcm(aesKey, GcmTagBytes);
            gcm.Encrypt(
                nonce,
                paddedPlaintext,
                ciphertextWithTag.AsSpan(0, paddedPlaintext.Length),
                ciphertextWithTag.AsSpan(paddedPlaintext.Length, GcmTagBytes),
                aad);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(aesKey);
            CryptographicOperations.ZeroMemory(paddedPlaintext);
        }

        return new RelayOuterEnvelope(
            RelayId: id,
            DestinationDomain: normDest,
            HopCount: 0,
            MaxHops: clampedMaxHops,
            VisitedDomains: Array.Empty<string>(),
            ExpiresAtUtc: expires,
            EphemeralPublicKeyBase64: Convert.ToBase64String(ephPubBytes),
            NonceBase64: Convert.ToBase64String(nonce),
            CiphertextBase64: Convert.ToBase64String(ciphertextWithTag));
    }

    public static RelayOpenResult OpenAndVerify(
        RelayOuterEnvelope outer,
        string localDomain,
        IFederationRelayEncryptionKey localRelayKey,
        Func<string, string?> resolveOriginSigningPublicKeyBase64,
        int clockSkewSeconds = 60,
        DateTimeOffset? now = null)
    {
        if (!localRelayKey.IsConfigured)
            return RelayOpenResult.Fail(503, "RELAY_KEY_NOT_CONFIGURED", "Local relay encryption key is not configured.");

        var ts = now ?? DateTimeOffset.UtcNow;
        if (outer.RelayId == Guid.Empty)
            return RelayOpenResult.Fail(400, "INVALID_RELAY_ID", "RelayId must be non-empty.");

        if (!FederationDomain.TryNormalize(localDomain, out var normLocal) ||
            !FederationDomain.TryNormalize(outer.DestinationDomain, out var normDest) ||
            !string.Equals(normLocal, normDest, StringComparison.Ordinal))
        {
            return RelayOpenResult.Fail(400, "RELAY_DESTINATION_MISMATCH", "Envelope destination does not match local domain.");
        }

        if (outer.MaxHops < 1 || outer.MaxHops > FederationRelayOptions.AbsoluteMaxHopsCap || outer.HopCount < 0 || outer.HopCount > outer.MaxHops)
            return RelayOpenResult.Fail(400, "INVALID_HOP_COUNT", "Relay hop count or max hops is out of bounds.");

        var skew = TimeSpan.FromSeconds(Math.Max(0, clockSkewSeconds));
        if (outer.ExpiresAtUtc.Add(skew) <= ts)
            return RelayOpenResult.Fail(400, "RELAY_EXPIRED", "Relay envelope has expired.");

        byte[] ephPubBytes, nonce, ciphertextWithTag;
        try
        {
            ephPubBytes = Convert.FromBase64String(outer.EphemeralPublicKeyBase64);
            nonce = Convert.FromBase64String(outer.NonceBase64);
            ciphertextWithTag = Convert.FromBase64String(outer.CiphertextBase64);
        }
        catch (FormatException)
        {
            return RelayOpenResult.Fail(400, "INVALID_RELAY_ENCODING", "Relay outer envelope contains invalid Base64.");
        }

        if (ephPubBytes.Length != 32 || nonce.Length != GcmNonceBytes || ciphertextWithTag.Length < LengthPrefixBytes + GcmTagBytes)
            return RelayOpenResult.Fail(400, "INVALID_RELAY_CRYPTO_FIELDS", "Relay outer cryptographic fields have invalid length.");

        var ctLen = ciphertextWithTag.Length - GcmTagBytes;
        var plaintext = new byte[ctLen];
        byte[]? aesKey = null;

        try
        {
            aesKey = localRelayKey.DeriveSharedSecret(ephPubBytes);
            var aad = BuildAad(outer.RelayId, normDest, outer.ExpiresAtUtc);
            using var gcm = new AesGcm(aesKey, GcmTagBytes);
            gcm.Decrypt(
                nonce,
                ciphertextWithTag.AsSpan(0, ctLen),
                ciphertextWithTag.AsSpan(ctLen, GcmTagBytes),
                plaintext,
                aad);
        }
        catch (Exception ex) when (ex is CryptographicException or ArgumentException)
        {
            return RelayOpenResult.Fail(403, "RELAY_DECRYPTION_FAILED", "Failed to decrypt or authenticate relay envelope.");
        }
        finally
        {
            if (aesKey is not null)
                CryptographicOperations.ZeroMemory(aesKey);
        }

        byte[] innerJsonBytes;
        try
        {
            if (!TryUnpadFrame(plaintext, out innerJsonBytes))
                return RelayOpenResult.Fail(400, "INVALID_RELAY_PADDING", "Relay inner envelope padding is invalid.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plaintext);
        }

        RelayInnerEnvelope? inner;
        try
        {
            inner = JsonSerializer.Deserialize<RelayInnerEnvelope>(innerJsonBytes, JsonOptions);
        }
        catch (JsonException)
        {
            return RelayOpenResult.Fail(400, "INVALID_RELAY_INNER_JSON", "Relay inner payload could not be parsed.");
        }

        if (inner is null)
            return RelayOpenResult.Fail(400, "INVALID_RELAY_INNER_JSON", "Relay inner payload is null.");

        if (!IsAllowedTargetPath(inner.TargetPath))
            return RelayOpenResult.Fail(403, "RELAY_TARGET_PATH_FORBIDDEN", "Target path is not allowed inside relay envelopes.");

        if (!FederationDomain.TryNormalize(inner.OriginDomain, out var normOrigin))
            return RelayOpenResult.Fail(400, "INVALID_ORIGIN_DOMAIN", "Inner OriginDomain is invalid.");

        if (inner.IssuedAtUtc > outer.ExpiresAtUtc || inner.IssuedAtUtc > ts.Add(skew))
            return RelayOpenResult.Fail(400, "INVALID_ORIGIN_TIMESTAMP", "Inner envelope timestamp is out of bounds.");

        var originPubBase64 = resolveOriginSigningPublicKeyBase64(normOrigin);
        if (string.IsNullOrWhiteSpace(originPubBase64))
            return RelayOpenResult.Fail(403, "ORIGIN_NOT_TRUSTED", $"Origin server '{normOrigin}' is not an allow-listed peer.");

        byte[] originPubBytes, originSigBytes;
        try
        {
            originPubBytes = Convert.FromBase64String(originPubBase64);
            originSigBytes = Convert.FromBase64String(inner.OriginSignatureBase64);
        }
        catch (FormatException)
        {
            return RelayOpenResult.Fail(403, "INVALID_ORIGIN_SIGNATURE", "Origin key or signature is invalid Base64.");
        }

        if (originPubBytes.Length != 32 || originSigBytes.Length != 64)
            return RelayOpenResult.Fail(403, "INVALID_ORIGIN_SIGNATURE", "Origin key or signature length is invalid.");

        var originCanonical = BuildOriginCanonicalBytes(
            outer.RelayId,
            normOrigin,
            normDest,
            inner.TargetPath,
            inner.PayloadJson,
            inner.IssuedAtUtc,
            outer.ExpiresAtUtc);

        var originPub = NSec.Cryptography.PublicKey.Import(SignatureAlgorithm.Ed25519, originPubBytes, KeyBlobFormat.RawPublicKey);
        if (!SignatureAlgorithm.Ed25519.Verify(originPub, originCanonical, originSigBytes))
            return RelayOpenResult.Fail(403, "ORIGIN_SIGNATURE_INVALID", "Origin Ed25519 signature verification failed.");

        return new RelayOpenResult(true, 200, null, null, inner with { OriginDomain = normOrigin, TargetPath = inner.TargetPath.Trim() });
    }

    public static RelayReceiptDto SignReceipt(
        IFederationSigner destinationSigner,
        Guid relayId,
        string destinationDomain,
        DateTimeOffset? deliveredAtUtc = null)
    {
        var normDest = FederationDomain.NormalizeOrThrow(destinationDomain, nameof(destinationDomain));
        var ts = deliveredAtUtc ?? DateTimeOffset.UtcNow;
        var canonical = BuildReceiptCanonicalBytes(relayId, normDest, ts);
        var sig = destinationSigner.Sign(canonical);
        return new RelayReceiptDto(relayId, normDest, ts, Convert.ToBase64String(sig));
    }

    public static bool VerifyReceipt(
        RelayReceiptDto receipt,
        string peerSigningPublicKeyBase64,
        int clockSkewSeconds = 60,
        DateTimeOffset? now = null)
    {
        if (receipt.RelayId == Guid.Empty) return false;
        if (!FederationDomain.TryNormalize(receipt.DestinationDomain, out var normDest)) return false;

        var ts = now ?? DateTimeOffset.UtcNow;
        var skew = TimeSpan.FromSeconds(Math.Max(0, clockSkewSeconds));
        if (receipt.DeliveredAtUtc > ts.Add(skew)) return false;

        byte[] pubBytes, sigBytes;
        try
        {
            pubBytes = Convert.FromBase64String(peerSigningPublicKeyBase64);
            sigBytes = Convert.FromBase64String(receipt.SignatureBase64);
        }
        catch (FormatException)
        {
            return false;
        }

        if (pubBytes.Length != 32 || sigBytes.Length != 64) return false;

        var canonical = BuildReceiptCanonicalBytes(receipt.RelayId, normDest, receipt.DeliveredAtUtc);
        var pub = NSec.Cryptography.PublicKey.Import(SignatureAlgorithm.Ed25519, pubBytes, KeyBlobFormat.RawPublicKey);
        return SignatureAlgorithm.Ed25519.Verify(pub, canonical, sigBytes);
    }

    public static S2SRouteAnnouncementRequest SignRouteAnnouncement(
        IFederationSigner announcerSigner,
        string announcerDomain,
        IReadOnlyList<S2SRouteEntryDto> routes,
        TimeSpan ttl,
        DateTimeOffset? now = null)
    {
        var normAnnouncer = FederationDomain.NormalizeOrThrow(announcerDomain, nameof(announcerDomain));
        var issued = now ?? DateTimeOffset.UtcNow;
        var expires = issued.Add(ttl);
        var normalizedRoutes = routes
            .Select(r => new S2SRouteEntryDto(
                FederationDomain.NormalizeOrThrow(r.DestinationDomain, nameof(routes)),
                r.HopCount,
                r.PathDomains.Select(p => FederationDomain.NormalizeOrThrow(p, nameof(routes))).ToList()))
            .OrderBy(r => r.DestinationDomain, StringComparer.Ordinal)
            .ThenBy(r => r.HopCount)
            .ThenBy(r => string.Join('>', r.PathDomains), StringComparer.Ordinal)
            .ToList();

        var canonical = BuildRouteAnnouncementCanonicalBytes(normAnnouncer, issued, expires, normalizedRoutes);
        var sig = announcerSigner.Sign(canonical);
        return new S2SRouteAnnouncementRequest(
            normAnnouncer,
            issued,
            expires,
            normalizedRoutes,
            Convert.ToBase64String(sig));
    }

    public static bool VerifyRouteAnnouncement(
        S2SRouteAnnouncementRequest announcement,
        string announcerSigningPublicKeyBase64,
        int clockSkewSeconds = 60,
        DateTimeOffset? now = null)
    {
        if (!FederationDomain.TryNormalize(announcement.AnnouncerDomain, out var normAnnouncer))
            return false;

        var ts = now ?? DateTimeOffset.UtcNow;
        var skew = TimeSpan.FromSeconds(Math.Max(0, clockSkewSeconds));
        if (announcement.IssuedAtUtc > ts.Add(skew) || announcement.ExpiresAtUtc.Add(skew) <= ts || announcement.IssuedAtUtc > announcement.ExpiresAtUtc)
            return false;

        byte[] pubBytes, sigBytes;
        try
        {
            pubBytes = Convert.FromBase64String(announcerSigningPublicKeyBase64);
            sigBytes = Convert.FromBase64String(announcement.SignatureBase64);
        }
        catch (FormatException)
        {
            return false;
        }

        if (pubBytes.Length != 32 || sigBytes.Length != 64) return false;

        var normRoutes = new List<S2SRouteEntryDto>(announcement.Routes.Count);
        foreach (var r in announcement.Routes)
        {
            if (!FederationDomain.TryNormalize(r.DestinationDomain, out var nd)) return false;
            var np = new List<string>(r.PathDomains.Count);
            foreach (var p in r.PathDomains)
            {
                if (!FederationDomain.TryNormalize(p, out var npi)) return false;
                np.Add(npi);
            }
            normRoutes.Add(new S2SRouteEntryDto(nd, r.HopCount, np));
        }

        var canonical = BuildRouteAnnouncementCanonicalBytes(normAnnouncer, announcement.IssuedAtUtc, announcement.ExpiresAtUtc, normRoutes);
        var pub = NSec.Cryptography.PublicKey.Import(SignatureAlgorithm.Ed25519, pubBytes, KeyBlobFormat.RawPublicKey);
        return SignatureAlgorithm.Ed25519.Verify(pub, canonical, sigBytes);
    }

    private static byte[] DecodeKey32(string base64, string paramName)
    {
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(base64);
        }
        catch (FormatException ex)
        {
            throw new ArgumentException("Relay encryption public key is not valid Base64.", paramName, ex);
        }
        if (bytes.Length != 32)
            throw new ArgumentException($"Relay encryption public key must be 32 bytes; got {bytes.Length}.", paramName);
        return bytes;
    }
}
