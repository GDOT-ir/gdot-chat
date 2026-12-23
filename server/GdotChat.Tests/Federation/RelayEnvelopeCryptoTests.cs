using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

public sealed class RelayEnvelopeCryptoTests
{
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    private static (Ed25519FederationSigner Signer, X25519FederationRelayEncryptionKey RelayKey, string PubSign, string PubEnc) MakeIdentity()
    {
        var seed = RandomNumberGenerator.GetBytes(32);
        var signer = new Ed25519FederationSigner(seed);
        var relayKey = X25519FederationRelayEncryptionKey.FromEd25519Seed(seed);
        return (signer, relayKey, Convert.ToBase64String(signer.PublicKey), Convert.ToBase64String(relayKey.PublicKey));
    }

    [Fact]
    public void SealAndOpen_RoundTrip_Succeeds_AndHidesOriginRecipientAndPayloadInOuterJson()
    {
        var a = MakeIdentity();
        var c = MakeIdentity();
        using var _1 = a.Signer; using var _2 = a.RelayKey;
        using var _3 = c.Signer; using var _4 = c.RelayKey;

        var recipientUserId = Guid.NewGuid();
        var innerPayload = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            IdempotencyKey: "msg-secret-key-123",
            OriginServerDomain: "origin-alpha.example",
            RecipientUserId: recipientUserId,
            RecipientDeviceId: Guid.NewGuid(),
            MessageType: 0,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("TOP_SECRET_SIGNAL_CIPHERTEXT")),
            Sealed: true), JsonOpts);

        var now = DateTimeOffset.UtcNow;
        var outer = RelayEnvelopeCrypto.Seal(
            originSigner: a.Signer,
            originDomain: "origin-alpha.example",
            destinationDomain: "dest-charlie.example",
            destinationRelayEncryptionPublicKeyBase64: c.PubEnc,
            targetPath: "/v1/s2s/messages",
            payloadJson: innerPayload,
            maxHops: 3,
            ttl: TimeSpan.FromMinutes(30),
            now: now);

        // Verify outer JSON leaks zero sender/recipient/target/payload metadata.
        var outerJson = JsonSerializer.Serialize(outer, JsonOpts);
        Assert.DoesNotContain("origin-alpha.example", outerJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(recipientUserId.ToString(), outerJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("/v1/s2s/messages", outerJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("msg-secret-key-123", outerJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("TOP_SECRET_SIGNAL_CIPHERTEXT", outerJson, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("dest-charlie.example", outerJson, StringComparison.OrdinalIgnoreCase);

        // Ciphertext must be padded to a fixed bucket (+ 16-byte GCM tag).
        var ctBytes = Convert.FromBase64String(outer.CiphertextBase64);
        Assert.Equal(2048 + 16, ctBytes.Length);

        var opened = RelayEnvelopeCrypto.OpenAndVerify(
            outer,
            "dest-charlie.example",
            c.RelayKey,
            origin => origin == "origin-alpha.example" ? a.PubSign : null,
            clockSkewSeconds: 60,
            now: now);

        Assert.True(opened.IsValid, opened.ErrorMessage);
        Assert.NotNull(opened.Inner);
        Assert.Equal("origin-alpha.example", opened.Inner!.OriginDomain);
        Assert.Equal("/v1/s2s/messages", opened.Inner.TargetPath);
        Assert.Equal(innerPayload, opened.Inner.PayloadJson);
    }

    [Fact]
    public void Seal_PadsMediumPayloadsToNextFixedBucket()
    {
        var a = MakeIdentity();
        var c = MakeIdentity();
        using var _1 = a.Signer; using var _2 = a.RelayKey;
        using var _3 = c.Signer; using var _4 = c.RelayKey;

        var smallPayload = "{\"k\":\"" + new string('x', 50) + "\"}";
        var smallOuter = RelayEnvelopeCrypto.Seal(a.Signer, "a.example", "c.example", c.PubEnc, "/v1/s2s/messages", smallPayload, 3, TimeSpan.FromMinutes(10));
        var medPayload = "{\"k\":\"" + new string('y', 2500) + "\"}";
        var medOuter = RelayEnvelopeCrypto.Seal(a.Signer, "a.example", "c.example", c.PubEnc, "/v1/s2s/messages", medPayload, 3, TimeSpan.FromMinutes(10));
        var largePayload = "{\"k\":\"" + new string('z', 9000) + "\"}";
        var largeOuter = RelayEnvelopeCrypto.Seal(a.Signer, "a.example", "c.example", c.PubEnc, "/v1/s2s/messages", largePayload, 3, TimeSpan.FromMinutes(10));

        Assert.Equal(2048 + 16, Convert.FromBase64String(smallOuter.CiphertextBase64).Length);
        Assert.Equal(8192 + 16, Convert.FromBase64String(medOuter.CiphertextBase64).Length);
        Assert.Equal(32768 + 16, Convert.FromBase64String(largeOuter.CiphertextBase64).Length);
    }

    [Fact]
    public void ExplicitX25519Keypair_WorksWithoutEd25519Derivation()
    {
        var a = MakeIdentity();
        var cSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var explicitPriv = RandomNumberGenerator.GetBytes(32);
        using var _1 = a.Signer; using var _2 = a.RelayKey;
        using var _3 = cSigner;
        using var cRelay = new X25519FederationRelayEncryptionKey(explicitPriv);

        var outer = RelayEnvelopeCrypto.Seal(a.Signer, "a.example", "c.example", Convert.ToBase64String(cRelay.PublicKey), "/v1/s2s/messages", "{}", 3, TimeSpan.FromMinutes(10));
        var opened = RelayEnvelopeCrypto.OpenAndVerify(outer, "c.example", cRelay, o => o == "a.example" ? a.PubSign : null);
        Assert.True(opened.IsValid);
    }

    [Fact]
    public void OpenAndVerify_RejectsWrongDestinationKey_AndAadTampering()
    {
        var a = MakeIdentity();
        var b = MakeIdentity();
        var c = MakeIdentity();
        using var _1 = a.Signer; using var _2 = a.RelayKey;
        using var _3 = b.Signer; using var _4 = b.RelayKey;
        using var _5 = c.Signer; using var _6 = c.RelayKey;

        var now = DateTimeOffset.UtcNow;
        var outer = RelayEnvelopeCrypto.Seal(a.Signer, "a.example", "c.example", c.PubEnc, "/v1/s2s/messages", "{\"ok\":true}", 3, TimeSpan.FromMinutes(10), now: now);

        // Wrong recipient X25519 key
        var wrongKey = RelayEnvelopeCrypto.OpenAndVerify(outer, "c.example", b.RelayKey, _ => a.PubSign, now: now);
        Assert.False(wrongKey.IsValid);
        Assert.Equal("RELAY_DECRYPTION_FAILED", wrongKey.ErrorCode);

        // Tampered RelayId (breaks AAD)
        var tamperedId = outer with { RelayId = Guid.NewGuid() };
        var idRes = RelayEnvelopeCrypto.OpenAndVerify(tamperedId, "c.example", c.RelayKey, _ => a.PubSign, now: now);
        Assert.False(idRes.IsValid);
        Assert.Equal("RELAY_DECRYPTION_FAILED", idRes.ErrorCode);

        // Tampered ExpiresAtUtc (breaks AAD)
        var tamperedExp = outer with { ExpiresAtUtc = outer.ExpiresAtUtc.AddSeconds(1) };
        var expRes = RelayEnvelopeCrypto.OpenAndVerify(tamperedExp, "c.example", c.RelayKey, _ => a.PubSign, now: now);
        Assert.False(expRes.IsValid);
        Assert.Equal("RELAY_DECRYPTION_FAILED", expRes.ErrorCode);

        // Tampered ciphertext byte
        var ct = Convert.FromBase64String(outer.CiphertextBase64);
        ct[10] ^= 0xFF;
        var tamperedCt = outer with { CiphertextBase64 = Convert.ToBase64String(ct) };
        var ctRes = RelayEnvelopeCrypto.OpenAndVerify(tamperedCt, "c.example", c.RelayKey, _ => a.PubSign, now: now);
        Assert.False(ctRes.IsValid);
        Assert.Equal("RELAY_DECRYPTION_FAILED", ctRes.ErrorCode);
    }

    [Fact]
    public void OpenAndVerify_RejectsUntrustedOrigin_ForgedOriginSignature_AndExpiredEnvelope()
    {
        var a = MakeIdentity();
        var rogue = MakeIdentity();
        var c = MakeIdentity();
        using var _1 = a.Signer; using var _2 = a.RelayKey;
        using var _3 = rogue.Signer; using var _4 = rogue.RelayKey;
        using var _5 = c.Signer; using var _6 = c.RelayKey;

        var now = DateTimeOffset.UtcNow;

        // Forged origin: rogue claims to be a.example
        var forged = RelayEnvelopeCrypto.Seal(rogue.Signer, "a.example", "c.example", c.PubEnc, "/v1/s2s/messages", "{}", 3, TimeSpan.FromMinutes(10), now: now);
        var forgedRes = RelayEnvelopeCrypto.OpenAndVerify(forged, "c.example", c.RelayKey, o => o == "a.example" ? a.PubSign : null, now: now);
        Assert.False(forgedRes.IsValid);
        Assert.Equal("ORIGIN_SIGNATURE_INVALID", forgedRes.ErrorCode);

        // Untrusted origin
        var untrusted = RelayEnvelopeCrypto.Seal(rogue.Signer, "evil.example", "c.example", c.PubEnc, "/v1/s2s/messages", "{}", 3, TimeSpan.FromMinutes(10), now: now);
        var untrustedRes = RelayEnvelopeCrypto.OpenAndVerify(untrusted, "c.example", c.RelayKey, o => o == "a.example" ? a.PubSign : null, now: now);
        Assert.False(untrustedRes.IsValid);
        Assert.Equal("ORIGIN_NOT_TRUSTED", untrustedRes.ErrorCode);

        // Expired envelope
        var valid = RelayEnvelopeCrypto.Seal(a.Signer, "a.example", "c.example", c.PubEnc, "/v1/s2s/messages", "{}", 3, TimeSpan.FromMinutes(5), now: now);
        var expiredRes = RelayEnvelopeCrypto.OpenAndVerify(valid, "c.example", c.RelayKey, _ => a.PubSign, clockSkewSeconds: 60, now: now.AddMinutes(10));
        Assert.False(expiredRes.IsValid);
        Assert.Equal("RELAY_EXPIRED", expiredRes.ErrorCode);
    }

    [Fact]
    public void TryUnpadFrame_RejectsNonZeroPaddingBytes()
    {
        var padded = RelayEnvelopeCrypto.PadFrame(Encoding.UTF8.GetBytes("{\"hello\":\"world\"}"));
        Assert.True(RelayEnvelopeCrypto.TryUnpadFrame(padded, out var unpadded));
        Assert.Equal("{\"hello\":\"world\"}", Encoding.UTF8.GetString(unpadded));

        padded[^1] = 0x01;
        Assert.False(RelayEnvelopeCrypto.TryUnpadFrame(padded, out _));
    }

    [Theory]
    [InlineData("/v1/s2s/messages", true)]
    [InlineData("/v1/s2s/relay/receipt", true)]
    [InlineData("/v1/s2s/groups/11111111-1111-1111-1111-111111111111/messages", true)]
    [InlineData("/v1/s2s/groups/11111111-1111-1111-1111-111111111111/sync", true)]
    [InlineData("/v1/s2s/users/alice", false)]
    [InlineData("/v1/s2s/attachments/11111111-1111-1111-1111-111111111111", false)]
    [InlineData("/v1/s2s/messages/../admin", false)]
    [InlineData("/v1/admin/users", false)]
    public void IsAllowedTargetPath_EnforcesStrictAllowlist(string path, bool expected)
    {
        Assert.Equal(expected, RelayEnvelopeCrypto.IsAllowedTargetPath(path));
    }

    [Fact]
    public void ReceiptAndRouteAnnouncement_SignAndVerify_DetectTampering()
    {
        var c = MakeIdentity();
        var other = MakeIdentity();
        using var _1 = c.Signer; using var _2 = c.RelayKey;
        using var _3 = other.Signer; using var _4 = other.RelayKey;

        var now = DateTimeOffset.UtcNow;
        var relayId = Guid.NewGuid();
        var receipt = RelayEnvelopeCrypto.SignReceipt(c.Signer, relayId, "c.example", now);

        Assert.True(RelayEnvelopeCrypto.VerifyReceipt(receipt, c.PubSign, now: now));
        Assert.False(RelayEnvelopeCrypto.VerifyReceipt(receipt, other.PubSign, now: now));
        Assert.False(RelayEnvelopeCrypto.VerifyReceipt(receipt with { RelayId = Guid.NewGuid() }, c.PubSign, now: now));

        var routes = new List<S2SRouteEntryDto>
        {
            new("d.example", 1, ["c.example", "d.example"]),
            new("e.example", 2, ["c.example", "d.example", "e.example"]),
        };
        var ann = RelayEnvelopeCrypto.SignRouteAnnouncement(c.Signer, "c.example", routes, TimeSpan.FromMinutes(5), now);

        Assert.True(RelayEnvelopeCrypto.VerifyRouteAnnouncement(ann, c.PubSign, now: now));
        Assert.False(RelayEnvelopeCrypto.VerifyRouteAnnouncement(ann, other.PubSign, now: now));
        Assert.False(RelayEnvelopeCrypto.VerifyRouteAnnouncement(ann, c.PubSign, now: now.AddMinutes(10)));
        Assert.False(RelayEnvelopeCrypto.VerifyRouteAnnouncement(ann with
        {
            Routes = [new("d.example", 1, ["c.example", "evil.example"])]
        }, c.PubSign, now: now));
    }
}
