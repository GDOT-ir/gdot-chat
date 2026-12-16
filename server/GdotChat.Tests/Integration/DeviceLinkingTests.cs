using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Phase 1 step 8 (SEC-03, SEC-10, ARC-04): QR link sessions (v1/link-sessions) on top of the
/// signed device list: pending 48 h by one DSK, instant by MIK or by two DSKs (co-sign), veto,
/// time-based activation, notifications, and the username pre-check. Every test registers its
/// own fresh accounts and devices.
/// </summary>
[Collection("Integration")]
public sealed class DeviceLinkingTests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    private readonly WebApplicationFactory<Program> _factory;

    public DeviceLinkingTests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory.IdentityHost;
    }

    // ---- helpers ---------------------------------------------------------------------------

    private sealed record Link(Guid Id, byte[] Secret, KitDevice Device)
    {
        public string SecretB64 => Convert.ToBase64String(Secret);
    }

    private static CreateLinkSessionRequest CreateRequest(KitDevice d, byte[] secret, DeviceBundleDto? bundle = null) => new(
        Convert.ToBase64String(SHA256.HashData(secret)),
        Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)),
        Convert.ToBase64String(d.IdentityKey),
        Convert.ToBase64String(d.DskPublic),
        (byte)d.Hw,
        bundle ?? d.Bundle());

    private static async Task<Link> CreateLinkAsync(WebApplicationFactory<Program> host, KitDevice d)
    {
        var secret = RandomNumberGenerator.GetBytes(32);
        using var anon = host.CreateClient();
        var r = await anon.PostAsJsonAsync("/v1/link-sessions", CreateRequest(d, secret));
        Assert.Equal(HttpStatusCode.Created, r.StatusCode);
        var res = (await r.Content.ReadFromJsonAsync<CreateLinkSessionResult>())!;
        return new Link(res.LinkId, secret, d);
    }

    private static HttpRequestMessage WithSecret(HttpMethod m, string url, string? secret, object? body = null)
    {
        var req = new HttpRequestMessage(m, url);
        if (secret is not null) req.Headers.Add("X-Link-Secret", secret);
        if (body is not null) req.Content = JsonContent.Create(body);
        return req;
    }

    private static Task<HttpResponseMessage> ResultAsync(HttpClient c, Link l, string? secret = null) =>
        c.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{l.Id}/result", secret ?? l.SecretB64));

    private static string Cipher(int n = 48) => Convert.ToBase64String(RandomNumberGenerator.GetBytes(n));

    /// <summary>Next list adding the link's device PENDING, endorsed and signed by <paramref name="by"/>.</summary>
    private static SignedDeviceList PendingAdd(KitAccount acct, KitDevice by, KitDevice newDevice)
    {
        var v = acct.Current!.List.Version + 1;
        var t = acct.NextIssuedAt();
        return acct.SignDsk(acct.Body(v, [.. acct.Carried(), acct.Entry(newDevice, acct.Endorse(by, newDevice), v, pending: true, activatesAt: t + H48)], issuedAt: t), by);
    }

    private static DeviceList InstantBody(KitAccount acct, KitDevice newDevice, DskCert cert)
    {
        var v = acct.Current!.List.Version + 1;
        return acct.Body(v, [.. acct.Carried(), acct.Entry(newDevice, cert, v)]);
    }

    private static Task<HttpResponseMessage> ApproveAsync(HttpClient c, Link l, SignedDeviceList s, string? secret = null) =>
        c.PostAsJsonAsync($"/v1/link-sessions/{l.Id}/approve",
            new ApproveLinkSessionRequest(secret ?? l.SecretB64, KitAccount.B64(s), Cipher()));

    private static async Task<HttpClient> LoginAsync(WebApplicationFactory<Program> host, KitDevice d) =>
        ChallengeKit.Authed(host, await ChallengeKit.LoginAsync(host, d));

    private static async Task<Device> DeviceAsync(WebApplicationFactory<Program> host, Guid id)
    {
        using var scope = host.Services.CreateScope();
        return await IdentityApi.Db(scope).Devices.AsNoTracking().SingleAsync(d => d.Id == id);
    }

    private static async Task<long> ServerVersionAsync(WebApplicationFactory<Program> host, Guid userId)
    {
        using var scope = host.Services.CreateScope();
        return (await IdentityApi.Db(scope).Users.AsNoTracking().SingleAsync(u => u.Id == userId)).CurrentDeviceListVersion;
    }

    /// <summary>Records step-8 notifications (the SignalR notifier is replaced in a private host).</summary>
    private sealed class RecordingNotifier : IMessageNotifier
    {
        public ConcurrentQueue<(string Kind, Guid[] To, object Payload)> Events { get; } = new();
        public Task NotifyEnvelopeAvailableAsync(Guid recipientDeviceId, Guid envelopeId, CancellationToken ct = default) => Task.CompletedTask;
        public Task NotifyPreKeysLowAsync(Guid deviceId, int remainingCount, CancellationToken ct = default) => Task.CompletedTask;
        public Task NotifySessionResetRequestedAsync(Guid targetDeviceId, Guid fromDeviceId, Guid fromUserId, CancellationToken ct = default) => Task.CompletedTask;
        public Task NotifyGroupMembershipChangedAsync(Guid recipientDeviceId, GroupMembershipChangedPayload payload, CancellationToken ct = default) => Task.CompletedTask;
        public Task NotifyEnvelopeAvailableManyAsync(IReadOnlyList<Guid> recipientDeviceIds, Guid envelopeIdForPayload, CancellationToken ct = default) => Task.CompletedTask;
        public Task NotifyGroupMembershipChangedManyAsync(IReadOnlyList<Guid> recipientDeviceIds, GroupMembershipChangedPayload payload, CancellationToken ct = default) => Task.CompletedTask;
        public Task NotifyDeviceListChangedManyAsync(IReadOnlyList<Guid> ids, DeviceListChangedPayload p, CancellationToken ct = default) { Events.Enqueue(("DeviceListChanged", ids.ToArray(), p)); return Task.CompletedTask; }
        public Task NotifyPendingDeviceAddedManyAsync(IReadOnlyList<Guid> ids, PendingDeviceAddedPayload p, CancellationToken ct = default) { Events.Enqueue(("PendingDeviceAdded", ids.ToArray(), p)); return Task.CompletedTask; }
        public Task NotifyCosignRequestedManyAsync(IReadOnlyList<Guid> ids, CosignRequestedPayload p, CancellationToken ct = default) { Events.Enqueue(("CosignRequested", ids.ToArray(), p)); return Task.CompletedTask; }
    }

    /// <summary>A private host (own IdentityClock singleton + recording notifier) on the same DB.</summary>
    private (WebApplicationFactory<Program> Host, IdentityClock Clock, RecordingNotifier Notes) PrivateHost()
    {
        var notes = new RecordingNotifier();
        var host = _factory.WithWebHostBuilder(b => b.ConfigureTestServices(s => s.AddSingleton<IMessageNotifier>(notes)));
        return (host, host.Services.GetRequiredService<IdentityClock>(), notes);
    }

    // ---- create / read -----------------------------------------------------------------------

    [Fact]
    public async Task Create_ThenApproverReadsKeys_OnlyWithTheRightSecret_AndNewDevicePollsWaiting()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone(HwLevel.SE);
        var link = await CreateLinkAsync(_factory, b);
        using var aClient = await LoginAsync(_factory, a);
        using var anon = _factory.CreateClient();

        var dto = await (await aClient.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{link.Id}", link.SecretB64))).Content.ReadFromJsonAsync<LinkSessionDto>();
        Assert.Equal(b.Id, dto!.DeviceId);
        Assert.Equal(Convert.ToBase64String(b.IdentityKey), dto.IdentityKeyBase64);
        Assert.Equal(Convert.ToBase64String(b.DskPublic), dto.DskPublicBase64);
        Assert.Equal((byte)HwLevel.SE, dto.HwLevel);
        Assert.Equal("waiting", dto.Status);

        var wrong = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        Assert.Equal(HttpStatusCode.NotFound, (await aClient.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{link.Id}", wrong))).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await aClient.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{link.Id}", null))).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await aClient.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{Guid.NewGuid()}", link.SecretB64))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{link.Id}", link.SecretB64))).StatusCode);

        var poll = await ResultAsync(anon, link);
        Assert.Equal(HttpStatusCode.OK, poll.StatusCode);
        Assert.Equal("waiting", (await poll.Content.ReadFromJsonAsync<LinkSessionResultDto>())!.Status);
        Assert.Equal(HttpStatusCode.NotFound, (await ResultAsync(anon, link, wrong)).StatusCode);
    }

    [Fact]
    public async Task Create_RejectsBadInput_AndDuplicateDeviceIds()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        using var anon = _factory.CreateClient();
        var secret = RandomNumberGenerator.GetBytes(32);
        var good = CreateRequest(b, secret);

        async Task<string> Bad(CreateLinkSessionRequest r)
        {
            var resp = await anon.PostAsJsonAsync("/v1/link-sessions", r);
            Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
            return await IdentityApi.ErrorAsync(resp);
        }

        await Bad(good with { SecretHashBase64 = Convert.ToBase64String(new byte[31]) });
        await Bad(good with { EphemeralPublicBase64 = "not base64!" });
        await Bad(good with { IdentityKeyBase64 = Convert.ToBase64String([0x06, .. b.IdentityKey[1..]]) });
        await Bad(good with { DskPublicBase64 = Convert.ToBase64String(new byte[65]) });
        await Bad(good with { HwLevel = 9 });
        var badSpk = await anon.PostAsJsonAsync("/v1/link-sessions", CreateRequest(b, secret, b.Bundle(badSpk: true)));
        Assert.Equal(HttpStatusCode.BadRequest, badSpk.StatusCode);

        // An existing device id (A) and a second session for the same new device are conflicts.
        var takenA = await anon.PostAsJsonAsync("/v1/link-sessions", good with { Device = good.Device with { DeviceId = a.Id } });
        Assert.Equal(HttpStatusCode.Conflict, takenA.StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await anon.PostAsJsonAsync("/v1/link-sessions", good)).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await anon.PostAsJsonAsync("/v1/link-sessions", good)).StatusCode);
    }

    // ---- pending (one DSK) -----------------------------------------------------------------

    [Fact]
    public async Task PendingApproval_AddsDevicePending48h_ResultIsReadOnce_AndNothingIsDeliveredToIt()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var link = await CreateLinkAsync(_factory, b);
        using var aClient = await LoginAsync(_factory, a);
        using var anon = _factory.CreateClient();

        var v2 = PendingAdd(acct, a, b);
        var r = await ApproveAsync(aClient, link, v2);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        acct.Accept(v2);
        var row = await DeviceAsync(_factory, b.Id);
        Assert.Equal(DeviceState.Pending, row.State);
        Assert.Equal(v2.List.IssuedAt + H48, row.ActivatesAt!.Value.ToUnixTimeMilliseconds());

        // The sealed approval reaches the new device exactly once.
        var res = await ResultAsync(anon, link);
        var body = (await res.Content.ReadFromJsonAsync<LinkSessionResultDto>())!;
        Assert.Equal("approved", body.Status);
        Assert.Equal(acct.AccountId, body.UserId);
        Assert.False(string.IsNullOrEmpty(body.ApprovalCiphertextBase64));
        Assert.Equal(HttpStatusCode.Gone, (await ResultAsync(anon, link)).StatusCode);
        // …and the session cannot be approved again.
        Assert.Equal(HttpStatusCode.Gone, (await ApproveAsync(aClient, link, PendingAdd(acct, a, acct.NewPhone()))).StatusCode);

        // B can log in, but other users neither see it nor reach it, 1:1 or group; B cannot approve links.
        var bAuth = await ChallengeKit.LoginAsync(_factory, b);
        using var bClient = ChallengeKit.Authed(_factory, bAuth);
        var (carolAcct, carolPhone) = await IdentityApi.RegisterAsync(_factory);
        using var carolAccount = carolAcct;
        using var carol = await LoginAsync(_factory, carolPhone);
        Assert.Equal(HttpStatusCode.OK, (await carol.GetAsync($"/v1/users/{acct.AccountId}/devices/{a.Id}/prekey-bundle")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await carol.GetAsync($"/v1/users/{acct.AccountId}/devices/{b.Id}/prekey-bundle")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await TestFlows.SendOpaqueAsync(carol, bAuth)).StatusCode);
        var group = (await (await carol.PostAsJsonAsync("/v1/groups", SignedGroup.FromKits(carolAcct, carolPhone, [(acct.AccountId, acct.MikPublic)], null))).Content.ReadFromJsonAsync<GroupSummaryDto>())!;
        var send = await carol.PostAsJsonAsync($"/v1/groups/{group.Id}/messages", new SendGroupMessageRequest(4, Convert.ToBase64String("g"u8.ToArray())));
        Assert.Equal(1, (await send.Content.ReadFromJsonAsync<SendGroupMessageResponse>())!.FanOutCount);
        Assert.Empty((await bClient.GetFromJsonAsync<List<MessageEnvelopeDto>>("/v1/messages/pending"))!);
        var other = await CreateLinkAsync(_factory, acct.NewPhone());
        Assert.Equal(HttpStatusCode.Forbidden, (await bClient.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{other.Id}", other.SecretB64))).StatusCode);
    }

    [Fact]
    public async Task Approve_RejectsListsThatDoNotAddTheSessionDevice_OrAreSignedBySomeoneElse()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var link = await CreateLinkAsync(_factory, b);
        using var aClient = await LoginAsync(_factory, a);

        // A list adding a different device than the QR's.
        var r = await ApproveAsync(aClient, link, PendingAdd(acct, a, acct.NewPhone()));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith("LINK_DEVICE_MISSING", await IdentityApi.ErrorAsync(r));

        // Same device id but a substituted identity key (MITM swapping keys).
        var impostor = acct.NewPhone();
        var v = acct.Current!.List.Version + 1;
        var t = acct.NextIssuedAt();
        var swapped = acct.Entry(impostor, acct.Endorse(a, impostor), v, pending: true, activatesAt: t + H48) with { DeviceId = b.Id };
        r = await ApproveAsync(aClient, link, acct.SignDsk(acct.Body(v, [.. acct.Carried(), swapped], issuedAt: t), a));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.StartsWith("LINK_DEVICE_MISMATCH", await IdentityApi.ErrorAsync(r));

        // Wrong secret → 404 (indistinguishable from unknown).
        Assert.Equal(HttpStatusCode.NotFound, (await ApproveAsync(aClient, link, PendingAdd(acct, a, b), Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)))).StatusCode);

        // Another account cannot add the device to *its* list via this session's caller check.
        var (mallory, mPhone) = await IdentityApi.RegisterAsync(_factory);
        using var m = mallory;
        using var mClient = await LoginAsync(_factory, mPhone);
        r = await ApproveAsync(mClient, link, PendingAdd(acct, a, b));
        Assert.Equal(HttpStatusCode.Forbidden, r.StatusCode);
        Assert.StartsWith("NOT_YOUR_ACCOUNT", await IdentityApi.ErrorAsync(r));

        // A DSK-signed approval must be signed by the caller (a second active phone C cannot pass A's list).
        var c = acct.NewPhone();
        var v2 = acct.SignMik(InstantBody(acct, c, acct.MikCert(c)));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, c.Bundle())).StatusCode);
        using var cClient = await LoginAsync(_factory, c);
        r = await ApproveAsync(cClient, link, PendingAdd(acct, a, b));
        Assert.Equal(HttpStatusCode.Forbidden, r.StatusCode);
        Assert.StartsWith("SIGNER_NOT_CALLER", await IdentityApi.ErrorAsync(r));

        // Nothing was accepted: still v2 and B is not a device.
        Assert.Equal(2, await ServerVersionAsync(_factory, acct.AccountId));
        using var scope = _factory.Services.CreateScope();
        Assert.False(await IdentityApi.Db(scope).Devices.AnyAsync(d => d.Id == b.Id));
    }

    [Fact]
    public async Task Veto_OwnDeviceRemovesThePendingDevice_AndItLosesAccess()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var d = acct.NewPhone();
        var link = await CreateLinkAsync(_factory, d);
        using var aClient = await LoginAsync(_factory, a);
        var v2 = PendingAdd(acct, a, d);
        Assert.Equal(HttpStatusCode.OK, (await ApproveAsync(aClient, link, v2)).StatusCode);
        acct.Accept(v2);
        var dAuth = await ChallengeKit.LoginAsync(_factory, d);

        var v3 = acct.SignDsk(acct.Body(3, acct.Carried(d.Id), [new RemovedDevice(d.Id, RemovalReason.VETO)]), a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3)).StatusCode);

        Assert.Equal(DeviceState.Vetoed, (await DeviceAsync(_factory, d.Id)).State);
        using var anon = _factory.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync("/v1/auth/refresh", new RefreshRequest(dAuth.RefreshToken))).StatusCode);
        using var dClient = ChallengeKit.Authed(_factory, dAuth);
        Assert.Equal(HttpStatusCode.Unauthorized, (await dClient.GetAsync("/v1/devices/me")).StatusCode);
        using var c2 = _factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(c2, d.Id);
        Assert.NotEqual(HttpStatusCode.OK, (await ChallengeKit.VerifyAsync(c2, ChallengeKit.Signed(ch, d.Id, d, d))).StatusCode);
    }

    // ---- instant: MIK and two DSKs ---------------------------------------------------------

    [Fact]
    public async Task MikApproval_AddsTheDeviceActiveImmediately()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var link = await CreateLinkAsync(_factory, b);
        using var aClient = await LoginAsync(_factory, a);
        var v2 = acct.SignMik(InstantBody(acct, b, acct.MikCert(b)));
        Assert.Equal(HttpStatusCode.OK, (await ApproveAsync(aClient, link, v2)).StatusCode);
        acct.Accept(v2);
        Assert.Equal(DeviceState.Active, (await DeviceAsync(_factory, b.Id)).State);

        var bAuth = await ChallengeKit.LoginAsync(_factory, b);
        var (carolAcct, carolPhone) = await IdentityApi.RegisterAsync(_factory);
        using var ca = carolAcct;
        using var carol = await LoginAsync(_factory, carolPhone);
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(carol, bAuth)).StatusCode);
    }

    [Fact]
    public async Task CoSign_TwoOwnDevicesAddInstantly_TheSameDeviceCannotSignTwice()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var c = acct.NewPhone();
        var v2 = acct.SignMik(InstantBody(acct, c, acct.MikCert(c)));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, c.Bundle())).StatusCode);
        using var aClient = await LoginAsync(_factory, a);
        using var cClient = await LoginAsync(_factory, c);

        var b = acct.NewPhone();
        var link = await CreateLinkAsync(_factory, b);
        var body = InstantBody(acct, b, acct.Endorse(a, b));
        var bytes = DeviceListCodec.Encode(body);
        var sigA = a.SignP256(DeviceListHashing.ListSigMessage(bytes));

        // A bad first signature is refused.
        var bad = (byte[])sigA.Clone();
        bad[3] ^= 1;
        var r = await aClient.PostAsJsonAsync($"/v1/link-sessions/{link.Id}/cosign-draft",
            new CosignDraftRequest(link.SecretB64, Convert.ToBase64String(bytes), Convert.ToBase64String(bad), Cipher()));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);

        r = await aClient.PostAsJsonAsync($"/v1/link-sessions/{link.Id}/cosign-draft",
            new CosignDraftRequest(link.SecretB64, Convert.ToBase64String(bytes), Convert.ToBase64String(sigA), Cipher()));
        Assert.Equal(HttpStatusCode.Accepted, r.StatusCode);
        using var anon = _factory.CreateClient();
        Assert.Equal("cosign_pending", (await (await ResultAsync(anon, link)).Content.ReadFromJsonAsync<LinkSessionResultDto>())!.Status);

        // A sees nothing to co-sign (its own draft); C sees it.
        Assert.Empty((await aClient.GetFromJsonAsync<List<CosignRequestDto>>("/v1/link-sessions/cosign-requests"))!);
        var reqs = (await cClient.GetFromJsonAsync<List<CosignRequestDto>>("/v1/link-sessions/cosign-requests"))!;
        var req = Assert.Single(reqs, x => x.LinkId == link.Id);
        Assert.Equal(a.Id, req.FirstDeviceId);
        Assert.Equal(b.Id, req.NewDevice.DeviceId);

        // A cannot be both signatures.
        var sameDevice = await aClient.PostAsJsonAsync($"/v1/link-sessions/{link.Id}/cosign", new CosignRequest(Convert.ToBase64String(sigA)));
        Assert.Equal(HttpStatusCode.Forbidden, sameDevice.StatusCode);
        Assert.StartsWith("SAME_DEVICE", await IdentityApi.ErrorAsync(sameDevice));
        // A forged second signature does not verify.
        var forged = await cClient.PostAsJsonAsync($"/v1/link-sessions/{link.Id}/cosign", new CosignRequest(Convert.ToBase64String(bad)));
        Assert.Equal(HttpStatusCode.BadRequest, forged.StatusCode);
        Assert.Equal(2, await ServerVersionAsync(_factory, acct.AccountId));

        // C signs exactly the draft body the server shows it.
        var draftBody = Convert.FromBase64String(req.DraftBodyBase64);
        Assert.Equal(bytes, draftBody);
        var sigC = c.SignP256(DeviceListHashing.ListSigMessage(draftBody));
        r = await cClient.PostAsJsonAsync($"/v1/link-sessions/{link.Id}/cosign", new CosignRequest(Convert.ToBase64String(sigC)));
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        Assert.Equal(3, await ServerVersionAsync(_factory, acct.AccountId));
        Assert.Equal(DeviceState.Active, (await DeviceAsync(_factory, b.Id)).State);
        Assert.Equal("approved", (await (await ResultAsync(anon, link)).Content.ReadFromJsonAsync<LinkSessionResultDto>())!.Status);

        // The stored list is a canonical DSK2 list by A and C.
        using var scope = _factory.Services.CreateScope();
        var stored = await IdentityApi.Db(scope).DeviceLists.AsNoTracking().SingleAsync(l => l.UserId == acct.AccountId && l.Version == 3);
        var signed = DeviceListCodec.DecodeSigned(stored.SignedEnvelope);
        Assert.Equal(ListSignerKind.DSK2, signed.Signer.Kind);
        Assert.Equal(new[] { a.Id, c.Id }.OrderBy(x => x), new[] { signed.Signer.DeviceIdA!.Value, signed.Signer.DeviceIdB!.Value }.OrderBy(x => x));
    }

    // ---- time: link expiry and 48 h activation; notifications --------------------------------

    [Fact]
    public async Task ShiftedClock_ExpiresUnapprovedLinks_AndActivatesPendingDevicesAfter48h_WithNotifications()
    {
        var (host, clock, notes) = PrivateHost();
        await using var _host = host;
        try
        {
            var (acct, a) = await IdentityApi.RegisterAsync(host);
            using var _ = acct;
            using var aClient = await LoginAsync(host, a);
            // A user sharing a group with the account (gets DeviceListChanged).
            var (carolAcct, carolPhone) = await IdentityApi.RegisterAsync(host);
            using var ca = carolAcct;
            var carolAuth = await ChallengeKit.LoginAsync(host, carolPhone);
            using var carol = ChallengeKit.Authed(host, carolAuth);
            (await carol.PostAsJsonAsync("/v1/groups", SignedGroup.FromKits(carolAcct, carolPhone, [(acct.AccountId, acct.MikPublic)], null))).EnsureSuccessStatusCode();

            // Unapproved links die after the approve window.
            var stale = await CreateLinkAsync(host, acct.NewPhone());
            clock.SetOffset((long)LinkSessionService.ApproveWindow.TotalMilliseconds + 1000);
            using var anon = host.CreateClient();
            Assert.Equal(HttpStatusCode.NotFound, (await ResultAsync(anon, stale)).StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, (await aClient.SendAsync(WithSecret(HttpMethod.Get, $"/v1/link-sessions/{stale.Id}", stale.SecretB64))).StatusCode);
            clock.SetOffset(0);

            var b = acct.NewPhone();
            var link = await CreateLinkAsync(host, b);
            var v2 = PendingAdd(acct, a, b);
            Assert.Equal(HttpStatusCode.OK, (await ApproveAsync(aClient, link, v2)).StatusCode);
            acct.Accept(v2);

            var pendingNote = Assert.Single(notes.Events, e => e.Kind == "PendingDeviceAdded");
            Assert.Equal([a.Id], pendingNote.To);
            var pp = (PendingDeviceAddedPayload)pendingNote.Payload;
            Assert.Equal(b.Id, pp.DeviceId);
            Assert.Equal(v2.List.IssuedAt + H48, pp.ActivatesAt);
            var changed = notes.Events.Where(e => e.Kind == "DeviceListChanged").ToList();
            // Own devices (the pending one too: it learns about activation / its own veto) + group co-members.
            Assert.Contains(changed, e => e.To.Contains(a.Id) && e.To.Contains(carolPhone.Id) && ((DeviceListChangedPayload)e.Payload).Version == 2);

            var bAuth = await ChallengeKit.LoginAsync(host, b);
            Assert.Equal(HttpStatusCode.NotFound, (await TestFlows.SendOpaqueAsync(carol, bAuth)).StatusCode);

            // 48 h later, without any new list, B becomes deliverable and may talk.
            clock.SetOffset(H48 + 1000);
            Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(carol, bAuth)).StatusCode);
            using var bClient = ChallengeKit.Authed(host, bAuth);
            Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(bClient, carolAuth)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await carol.GetAsync($"/v1/users/{acct.AccountId}/devices/{b.Id}/prekey-bundle")).StatusCode);
        }
        finally
        {
            clock.SetOffset(0);
        }
    }

    [Fact]
    public async Task CoSignDraft_NotifiesTheOtherActiveOwnDevices()
    {
        var (host, _, notes) = PrivateHost();
        await using var _host = host;
        var (acct, a) = await IdentityApi.RegisterAsync(host);
        using var _ = acct;
        var c = acct.NewPhone();
        var v2 = acct.SignMik(InstantBody(acct, c, acct.MikCert(c)));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(host, acct, v2, c.Bundle())).StatusCode);
        using var aClient = await LoginAsync(host, a);
        var b = acct.NewPhone();
        var link = await CreateLinkAsync(host, b);
        var bytes = DeviceListCodec.Encode(InstantBody(acct, b, acct.Endorse(a, b)));
        var r = await aClient.PostAsJsonAsync($"/v1/link-sessions/{link.Id}/cosign-draft",
            new CosignDraftRequest(link.SecretB64, Convert.ToBase64String(bytes), Convert.ToBase64String(a.SignP256(DeviceListHashing.ListSigMessage(bytes))), Cipher()));
        Assert.Equal(HttpStatusCode.Accepted, r.StatusCode);
        var note = Assert.Single(notes.Events, e => e.Kind == "CosignRequested");
        Assert.Equal([c.Id], note.To);
        Assert.Equal(link.Id, ((CosignRequestedPayload)note.Payload).LinkId);
    }

    // ---- username pre-check ----------------------------------------------------------------

    [Fact]
    public async Task UsernameAvailable_ReportsFreeTakenAndInvalid_CaseInsensitive()
    {
        using var acct = new KitAccount();
        var (v1, phone) = acct.Genesis();
        var name = $"Av{Guid.NewGuid():N}"[..20];
        using var anon = _factory.CreateClient();

        async Task<UsernameAvailabilityDto> Check(string q) =>
            (await anon.GetFromJsonAsync<UsernameAvailabilityDto>($"/v1/accounts/username-available?username={Uri.EscapeDataString(q)}"))!;

        var free = await Check(name);
        Assert.True(free.Available);
        Assert.Equal(name.ToLowerInvariant(), free.Username);
        Assert.Equal(HttpStatusCode.Created, (await IdentityApi.CreateAccountAsync(anon, acct.CreateRequest(v1, phone, name))).StatusCode);
        var taken = await Check(name.ToUpperInvariant());
        Assert.False(taken.Available);
        Assert.Equal("taken", taken.Reason);
        Assert.Equal("invalid", (await Check("   ")).Reason);
        Assert.Equal("invalid", (await Check(new string('x', DeviceListService.MaxUsernameLength + 1))).Reason);
    }
}
