using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.SealedSender;
using GdotChat.Application.Security;

namespace GdotChat.Tests.Integration;

[Collection("Integration")]
public sealed class KyberPreKeysAndLibSignalCertTests
{
    private readonly GdotChatWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public KyberPreKeysAndLibSignalCertTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateClient();
    }

    private static byte[] MakeFakeKyber1024PublicKey()
    {
        var bytes = new byte[SignedPreKeySignature.Kyber1024PublicKeyLength];
        bytes[0] = SignedPreKeySignature.Kyber1024Type;
        RandomNumberGenerator.Fill(bytes.AsSpan(1));
        return bytes;
    }

    [Fact]
    public async Task UploadAndFetchBundle_ConsumesOneTimeKyberPreKeysThenFallsBackToLastResort()
    {
        var (regReq, keys) = TestData.CreateRegisterRequestWithKeys(oneTimePreKeyCount: 5);
        var target = await _client.RegisterAsync(regReq);
        var caller = await _client.RegisterAsync();

        using var targetClient = _factory.CreateClient();
        targetClient.SetBearer(target.AccessToken);
        using var callerClient = _factory.CreateClient();
        callerClient.SetBearer(caller.AccessToken);

        var lrPub = MakeFakeKyber1024PublicKey();
        var lrSig = SignedPreKeySignature.Sign(keys.IdentityPrivateKey, lrPub);
        var otk1Pub = MakeFakeKyber1024PublicKey();
        var otk1Sig = SignedPreKeySignature.Sign(keys.IdentityPrivateKey, otk1Pub);
        var otk2Pub = MakeFakeKyber1024PublicKey();
        var otk2Sig = SignedPreKeySignature.Sign(keys.IdentityPrivateKey, otk2Pub);

        var uploadReq = new UploadPreKeysRequest(
            SignedPreKey: keys.CreateSignedPreKey(2),
            OneTimePreKeys: [],
            LastResortKyberPreKey: new KyberPreKeyDto(9000, Convert.ToBase64String(lrPub), Convert.ToBase64String(lrSig)),
            OneTimeKyberPreKeys:
            [
                new KyberPreKeyDto(10, Convert.ToBase64String(otk1Pub), Convert.ToBase64String(otk1Sig)),
                new KyberPreKeyDto(11, Convert.ToBase64String(otk2Pub), Convert.ToBase64String(otk2Sig)),
            ]);

        var uploadRes = await targetClient.PutAsJsonAsync($"/v1/devices/{target.DeviceId}/prekeys", uploadReq);
        Assert.Equal(HttpStatusCode.NoContent, uploadRes.StatusCode);

        // Fetch 1 -> consumes one-time Kyber key 10
        var b1 = await callerClient.GetFromJsonAsync<PreKeyBundleDto>(
            $"/v1/users/{target.UserId}/devices/{target.DeviceId}/prekey-bundle");
        Assert.NotNull(b1?.KyberPreKey);
        Assert.Equal(10, b1.KyberPreKey.KeyId);
        Assert.Equal(Convert.ToBase64String(otk1Pub), b1.KyberPreKey.PublicKeyBase64);

        // Fetch 2 -> consumes one-time Kyber key 11
        var b2 = await callerClient.GetFromJsonAsync<PreKeyBundleDto>(
            $"/v1/users/{target.UserId}/devices/{target.DeviceId}/prekey-bundle");
        Assert.NotNull(b2?.KyberPreKey);
        Assert.Equal(11, b2.KyberPreKey.KeyId);

        // Fetch 3 & 4 -> one-time Kyber prekeys exhausted, falls back to last-resort 9000 without consuming it
        var b3 = await callerClient.GetFromJsonAsync<PreKeyBundleDto>(
            $"/v1/users/{target.UserId}/devices/{target.DeviceId}/prekey-bundle");
        var b4 = await callerClient.GetFromJsonAsync<PreKeyBundleDto>(
            $"/v1/users/{target.UserId}/devices/{target.DeviceId}/prekey-bundle");
        Assert.NotNull(b3?.KyberPreKey);
        Assert.NotNull(b4?.KyberPreKey);
        Assert.Equal(9000, b3.KyberPreKey.KeyId);
        Assert.Equal(9000, b4.KyberPreKey.KeyId);
    }

    [Fact]
    public async Task UploadKyberPreKey_WithInvalidSignatureOrLength_Returns400()
    {
        var (regReq, keys) = TestData.CreateRegisterRequestWithKeys(oneTimePreKeyCount: 2);
        var target = await _client.RegisterAsync(regReq);

        using var targetClient = _factory.CreateClient();
        targetClient.SetBearer(target.AccessToken);

        // Bad signature
        var lrPub = MakeFakeKyber1024PublicKey();
        // negative-sig-test: invalid Kyber prekey signature must be rejected with 400
        var badSig = new byte[64];
        RandomNumberGenerator.Fill(badSig);
        var badSigReq = new UploadPreKeysRequest(
            SignedPreKey: keys.CreateSignedPreKey(2),
            OneTimePreKeys: [],
            LastResortKyberPreKey: new KyberPreKeyDto(9001, Convert.ToBase64String(lrPub), Convert.ToBase64String(badSig)));

        var res1 = await targetClient.PutAsJsonAsync($"/v1/devices/{target.DeviceId}/prekeys", badSigReq);
        Assert.Equal(HttpStatusCode.BadRequest, res1.StatusCode);

        // Wrong length
        var shortKey = new byte[33];
        shortKey[0] = SignedPreKeySignature.Kyber1024Type;
        var shortSig = SignedPreKeySignature.Sign(keys.IdentityPrivateKey, shortKey);
        var badLenReq = new UploadPreKeysRequest(
            SignedPreKey: keys.CreateSignedPreKey(3),
            OneTimePreKeys: [],
            LastResortKyberPreKey: new KyberPreKeyDto(9002, Convert.ToBase64String(shortKey), Convert.ToBase64String(shortSig)));

        var res2 = await targetClient.PutAsJsonAsync($"/v1/devices/{target.DeviceId}/prekeys", badLenReq);
        Assert.Equal(HttpStatusCode.BadRequest, res2.StatusCode);
    }

    [Fact]
    public async Task ServerInfoAndSenderCert_ExposeLibSignalTrustRootAndCertificate()
    {
        var info = await _client.GetFromJsonAsync<ServerInfoController.ServerInfoDto>("/v1/server/info");
        Assert.NotNull(info);
        Assert.True(info.SealedSender);
        Assert.False(string.IsNullOrWhiteSpace(info.LibSignalTrustRootPublicKey));

        var trustRoot = Convert.FromBase64String(info.LibSignalTrustRootPublicKey!);
        Assert.Equal(33, trustRoot.Length);
        Assert.Equal(0x05, trustRoot[0]);

        var user = await _client.RegisterAsync();
        using var authed = _factory.CreateClient();
        authed.SetBearer(user.AccessToken);

        var certDto = await authed.GetFromJsonAsync<SenderCertificateDto>("/v1/sealed/sender-certificate");
        Assert.NotNull(certDto);
        Assert.False(string.IsNullOrWhiteSpace(certDto.LibSignalCertificateBase64));
        var certBytes = Convert.FromBase64String(certDto.LibSignalCertificateBase64!);
        Assert.True(certBytes.Length > 150);
    }

    [Fact]
    public void LibSignalSenderCertBuilder_IsDeterministicAndValidatesDeviceRange()
    {
        var seed = new byte[32];
        for (var i = 0; i < 32; i++) seed[i] = (byte)(i + 1);

        var b1 = new LibSignalSenderCertBuilder(seed);
        var b2 = new LibSignalSenderCertBuilder(seed);
        Assert.Equal(b1.TrustRootPublicKeyDjb, b2.TrustRootPublicKeyDjb);
        Assert.Equal(33, b1.TrustRootPublicKeyDjb.Length);
        Assert.Equal(0x05, b1.TrustRootPublicKeyDjb[0]);

        var (_, idPub) = SignedPreKeySignature.GenerateIdentityKeyPair();
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            b1.IssueSenderCertificate(Guid.NewGuid(), 0, idPub, DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds()));
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            b1.IssueSenderCertificate(Guid.NewGuid(), 128, idPub, DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds()));
    }
}
