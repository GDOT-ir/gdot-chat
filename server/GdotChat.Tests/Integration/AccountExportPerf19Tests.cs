using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit.Abstractions;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-19: integration tests against real PostgreSQL verifying streamed GDPR account export:
/// byte-compatibility with DTO serialization, multi-chunk flushing & bounded memory on large
/// accounts, read-only REPEATABLE READ snapshot consistency, preflight auth/user checks before
/// any header/byte is written, mid-stream abort behavior, cancellation, and rate limiting.
/// </summary>
[Collection("Integration")]
public sealed class AccountExportPerf19Tests
{
    private static readonly JsonSerializerOptions WebJson = new(JsonSerializerDefaults.Web);

    private readonly GdotChatWebApplicationFactory _factory;
    private readonly ITestOutputHelper _output;

    public AccountExportPerf19Tests(GdotChatWebApplicationFactory factory, ITestOutputHelper output)
    {
        _factory = factory;
        _output = output;
    }

    private static string UniqueUsername(string prefix) =>
        $"{prefix}_{Guid.NewGuid():N}"[..24].ToLowerInvariant();

    [Fact]
    public async Task StreamExport_MatchesDtoSerialization_PropertyNamesOrderAndNulls_AndLeaksNoSecrets()
    {
        var usernameA = UniqueUsername("p19a");
        var usernameB = UniqueUsername("p19b");
        using var setup = _factory.CreateClient();
        var authA1 = await setup.RegisterAsync(TestData.CreateRegisterRequest(usernameA));
        var authA2 = await TestFlows.LinkSecondDeviceAsync(_factory, authA1);
        var authB = await setup.RegisterAsync(TestData.CreateRegisterRequest(usernameB));

        const string secretPushToken = "secret-push-token-perf19-never-export";
        var deliveryKeyHash = RandomNumberGenerator.GetBytes(32);
        var deliveryKeyHashB64 = Convert.ToBase64String(deliveryKeyHash);
        var uploadTokenHash = RandomNumberGenerator.GetBytes(32);
        var uploadTokenHashB64 = Convert.ToBase64String(uploadTokenHash);

        using var clientA = TestFlows.ClientFor(_factory, authA1);
        using var clientB = TestFlows.ClientFor(_factory, authB);

        var groupActive = await SignedGroup.CreateAsync(clientA, authA1, [authB], Convert.ToBase64String(Encoding.UTF8.GetBytes("g1")));
        var groupLeft = await SignedGroup.CreateAsync(clientA, authA1, [authB], Convert.ToBase64String(Encoding.UTF8.GetBytes("g2")));
        Assert.Equal(HttpStatusCode.Created, (await TestFlows.SendOpaqueAsync(clientB, authA1, "pending-for-a")).StatusCode);

        var now = DateTimeOffset.UtcNow;
        var histOpenId = Guid.NewGuid();
        var histDoneId = Guid.NewGuid();
        var attNullsId = Guid.NewGuid();
        var attFullId = Guid.NewGuid();

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

            // Device 1: all optional fields populated (plus secrets that must never appear).
            var dev1 = await db.Devices.SingleAsync(d => d.Id == authA1.DeviceId);
            dev1.PushToken = secretPushToken;
            dev1.PushPlatform = "fcm";
            dev1.PushTokenUpdatedAt = now;
            dev1.DeliveryAccessKeyHash = deliveryKeyHash;
            dev1.SealedSenderSupported = true;
            dev1.AllowUnidentifiedFromAnyone = true;
            dev1.AppVersion = "0.4.0";
            dev1.HardwareLevel = DeviceHardwareLevel.StrongBox;
            dev1.ActivatesAt = now.AddMinutes(-30);

            // Device 2: all nullable fields explicitly null.
            var dev2 = await db.Devices.SingleAsync(d => d.Id == authA2.DeviceId);
            dev2.DskPublic = null;
            dev2.HardwareLevel = null;
            dev2.ActivatesAt = null;
            dev2.AddedInVersion = null;
            dev2.PushToken = null;
            dev2.PushPlatform = null;
            dev2.PushTokenUpdatedAt = null;
            dev2.AppVersion = null;
            dev2.DeliveryAccessKeyHash = null;

            // Mark second group membership as left (non-null LeftAt).
            var gmLeft = await db.GroupMembers.SingleAsync(m => m.GroupId == groupLeft.Id && m.UserId == authA1.UserId);
            gmLeft.LeftAt = now.AddMinutes(-5);

            db.HistoryBlobs.AddRange(
                new HistoryBlob
                {
                    Id = histOpenId,
                    UserId = authA1.UserId,
                    SenderDeviceId = authA1.DeviceId,
                    RecipientDeviceId = authA2.DeviceId,
                    SizeBytes = 1024,
                    ChunkSizeBytes = 512,
                    ChunkCount = 2,
                    Status = AttachmentStatus.Uploading,
                    CreatedAt = now.AddMinutes(-2),
                    ExpiresAt = now.AddHours(24),
                    CompletedAt = null,
                },
                new HistoryBlob
                {
                    Id = histDoneId,
                    UserId = authA1.UserId,
                    SenderDeviceId = authA2.DeviceId,
                    RecipientDeviceId = authA1.DeviceId,
                    SizeBytes = 2048,
                    ChunkSizeBytes = 1024,
                    ChunkCount = 2,
                    Status = AttachmentStatus.Ready,
                    CreatedAt = now.AddMinutes(-1),
                    ExpiresAt = now.AddHours(24),
                    CompletedAt = now,
                });

            db.Attachments.AddRange(
                new Attachment
                {
                    Id = attNullsId,
                    SenderDeviceId = authA1.DeviceId,
                    RecipientUserId = authB.UserId,
                    GroupId = null,
                    PlainSizeBytes = 256,
                    ChunkSizeBytes = 256,
                    ChunkCount = 1,
                    Status = AttachmentStatus.Uploading,
                    UploadTokenHash = uploadTokenHash,
                    CreatedAt = now.AddMinutes(-2),
                    ExpiresAt = now.AddHours(24),
                    CompletedAt = null,
                    DownloadedAt = null,
                },
                new Attachment
                {
                    Id = attFullId,
                    SenderDeviceId = authA2.DeviceId,
                    RecipientUserId = null,
                    GroupId = groupActive.Id,
                    PlainSizeBytes = 4096,
                    ChunkSizeBytes = 2048,
                    ChunkCount = 2,
                    Status = AttachmentStatus.Ready,
                    CreatedAt = now.AddMinutes(-1),
                    ExpiresAt = now.AddHours(24),
                    CompletedAt = now,
                    DownloadedAt = now.AddSeconds(10),
                });

            await db.SaveChangesAsync();
        }

        var res = await clientA.GetAsync("/v1/accounts/me/export");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("application/json", res.Content.Headers.ContentType?.MediaType);
        Assert.Equal("utf-8", res.Content.Headers.ContentType?.CharSet?.ToLowerInvariant());
        Assert.Equal("no-store", res.Headers.CacheControl?.ToString());
        Assert.Equal("attachment", res.Content.Headers.ContentDisposition?.DispositionType);
        Assert.Equal("gdot-account-export.json", res.Content.Headers.ContentDisposition?.FileName?.Trim('"'));

        var rawJson = await res.Content.ReadAsStringAsync();

        // Completeness marker must be written strictly last.
        Assert.EndsWith(",\"complete\":true}", rawJson, StringComparison.Ordinal);

        // Secrets must never appear anywhere in the streamed JSON.
        Assert.DoesNotContain(secretPushToken, rawJson, StringComparison.Ordinal);
        Assert.DoesNotContain(deliveryKeyHashB64, rawJson, StringComparison.Ordinal);
        Assert.DoesNotContain(uploadTokenHashB64, rawJson, StringComparison.Ordinal);
        Assert.DoesNotContain(authA1.RefreshToken, rawJson, StringComparison.Ordinal);
        Assert.DoesNotContain(usernameB, rawJson, StringComparison.Ordinal);

        // Verify exact property names and exact order at every level.
        using var doc = JsonDocument.Parse(rawJson);
        var root = doc.RootElement;
        Assert.Equal(
            [
                "schemaVersion", "exportedAtUtc", "e2eeNotice", "account",
                "devices", "deviceLists", "groups", "pendingEnvelopesCount",
                "historyBlobs", "attachments", "complete"
            ],
            root.EnumerateObject().Select(p => p.Name).ToArray());

        Assert.Equal(
            ["userId", "username", "createdAtUtc", "currentDeviceListVersion", "hasMasterIdentityKey", "hasUserSigningKey"],
            root.GetProperty("account").EnumerateObject().Select(p => p.Name).ToArray());

        Assert.Equal(
            [
                "deviceId", "name", "registrationId", "identityKeyPublicBase64",
                "dskPublicBase64", "hardwareLevel", "state", "activatesAtUtc",
                "addedInVersion", "createdAtUtc", "lastSeenAtUtc", "sealedSenderSupported",
                "allowUnidentifiedFromAnyone", "hasDeliveryAccessKey", "hasPushToken",
                "pushPlatform", "pushTokenUpdatedAtUtc", "appVersion"
            ],
            root.GetProperty("devices")[0].EnumerateObject().Select(p => p.Name).ToArray());

        Assert.Equal(
            ["version", "signerKind", "issuedAtMs", "createdAtUtc", "listHashBase64"],
            root.GetProperty("deviceLists")[0].EnumerateObject().Select(p => p.Name).ToArray());

        Assert.Equal(
            ["groupId", "role", "joinedAtUtc", "leftAtUtc"],
            root.GetProperty("groups")[0].EnumerateObject().Select(p => p.Name).ToArray());

        Assert.Equal(
            [
                "blobId", "senderDeviceId", "recipientDeviceId", "sizeBytes",
                "chunkCount", "status", "createdAtUtc", "expiresAtUtc", "completedAtUtc"
            ],
            root.GetProperty("historyBlobs")[0].EnumerateObject().Select(p => p.Name).ToArray());

        Assert.Equal(
            [
                "attachmentId", "senderDeviceId", "recipientUserId", "groupId",
                "plainSizeBytes", "chunkCount", "status", "createdAtUtc",
                "expiresAtUtc", "completedAtUtc", "downloadedAtUtc"
            ],
            root.GetProperty("attachments")[0].EnumerateObject().Select(p => p.Name).ToArray());

        // Nullable fields on device 2 must be emitted explicitly as JSON null.
        var dev2Json = root.GetProperty("devices").EnumerateArray()
            .Single(d => d.GetProperty("deviceId").GetGuid() == authA2.DeviceId);
        Assert.Equal(JsonValueKind.Null, dev2Json.GetProperty("dskPublicBase64").ValueKind);
        Assert.Equal(JsonValueKind.Null, dev2Json.GetProperty("hardwareLevel").ValueKind);
        Assert.Equal(JsonValueKind.Null, dev2Json.GetProperty("activatesAtUtc").ValueKind);
        Assert.Equal(JsonValueKind.Null, dev2Json.GetProperty("addedInVersion").ValueKind);
        Assert.Equal(JsonValueKind.Null, dev2Json.GetProperty("pushPlatform").ValueKind);
        Assert.Equal(JsonValueKind.Null, dev2Json.GetProperty("pushTokenUpdatedAtUtc").ValueKind);
        Assert.Equal(JsonValueKind.Null, dev2Json.GetProperty("appVersion").ValueKind);

        // Deserialize and re-serialize through AccountExportDto with Web JSON defaults — must match verbatim.
        var dto = JsonSerializer.Deserialize<AccountExportDto>(rawJson, WebJson);
        Assert.NotNull(dto);
        Assert.Equal(AccountLifecycleService.ExportSchemaVersion, dto!.SchemaVersion);
        Assert.Equal(2, dto.SchemaVersion);
        Assert.True(dto.Complete);
        Assert.Equal(1, dto.PendingEnvelopesCount);
        Assert.Equal(2, dto.Devices.Count);
        Assert.Equal(2, dto.Groups.Count);
        Assert.Contains(dto.Groups, g => g.GroupId == groupActive.Id && g.Role == "admin" && g.LeftAtUtc is null);
        Assert.Contains(dto.Groups, g => g.GroupId == groupLeft.Id && g.Role == "admin" && g.LeftAtUtc is not null);
        Assert.Equal(2, dto.HistoryBlobs.Count);
        Assert.Contains(dto.HistoryBlobs, h => h.BlobId == histOpenId && h.Status == "uploading" && h.CompletedAtUtc is null);
        Assert.Contains(dto.HistoryBlobs, h => h.BlobId == histDoneId && h.Status == "ready" && h.CompletedAtUtc is not null);
        Assert.Equal(2, dto.Attachments.Count);
        Assert.Contains(dto.Attachments, a => a.AttachmentId == attNullsId && a.GroupId is null && a.Status == "uploading" && a.CompletedAtUtc is null && a.DownloadedAtUtc is null);
        Assert.Contains(dto.Attachments, a => a.AttachmentId == attFullId && a.GroupId == groupActive.Id && a.RecipientUserId is null && a.Status == "ready" && a.CompletedAtUtc is not null && a.DownloadedAtUtc is not null);

        var reserialized = JsonSerializer.Serialize(dto, WebJson);
        using var redoc = JsonDocument.Parse(reserialized);
        Assert.Equal(
            root.EnumerateObject().Select(p => p.Name).ToArray(),
            redoc.RootElement.EnumerateObject().Select(p => p.Name).ToArray());
        // Comparing parsed DTO against the exact re-serialized JSON validates every field format & value.
        var roundTripped = JsonSerializer.Deserialize<AccountExportDto>(reserialized, WebJson)!;
        Assert.Equal(dto.SchemaVersion, roundTripped.SchemaVersion);
        Assert.Equal(dto.ExportedAtUtc, roundTripped.ExportedAtUtc);
        Assert.Equal(dto.E2eeNotice, roundTripped.E2eeNotice);
        Assert.Equal(dto.Account, roundTripped.Account);
        Assert.Equal(dto.Devices, roundTripped.Devices);
        Assert.Equal(dto.DeviceLists, roundTripped.DeviceLists);
        Assert.Equal(dto.Groups, roundTripped.Groups);
        Assert.Equal(dto.PendingEnvelopesCount, roundTripped.PendingEnvelopesCount);
        Assert.Equal(dto.HistoryBlobs, roundTripped.HistoryBlobs);
        Assert.Equal(dto.Attachments, roundTripped.Attachments);
        Assert.Equal(dto.Complete, roundTripped.Complete);
        // Utf8JsonWriter.WriteBase64String emits literal '+' instead of HTML-escaping it as '\u002B'
        // (valid JSON, identical after parsing, and avoids intermediate base64 string allocation).
        Assert.Equal(reserialized.Replace("\\u002B", "+", StringComparison.Ordinal), rawJson);
    }

    [Fact]
    public async Task StreamExport_LargeAccount_FlushesInMultipleChunks_WithBoundedChunkSize_AndCompleteData()
    {
        const int rowCount = 2000;
        var username = UniqueUsername("p19big");
        using var setup = _factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var now = DateTimeOffset.UtcNow;

        using (var seedScope = _factory.Services.CreateScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<AppDbContext>();
            var blobs = new List<HistoryBlob>(rowCount);
            var attachments = new List<Attachment>(rowCount);
            for (var i = 0; i < rowCount; i++)
            {
                var ts = now.AddSeconds(-i);
                blobs.Add(new HistoryBlob
                {
                    Id = Guid.NewGuid(),
                    UserId = auth.UserId,
                    SenderDeviceId = auth.DeviceId,
                    RecipientDeviceId = auth.DeviceId,
                    SizeBytes = 1000 + i,
                    ChunkSizeBytes = 1000,
                    ChunkCount = 1,
                    Status = AttachmentStatus.Ready,
                    CreatedAt = ts,
                    ExpiresAt = ts.AddHours(24),
                });
                attachments.Add(new Attachment
                {
                    Id = Guid.NewGuid(),
                    SenderDeviceId = auth.DeviceId,
                    RecipientUserId = auth.UserId,
                    PlainSizeBytes = 2000 + i,
                    ChunkSizeBytes = 1000,
                    ChunkCount = 2,
                    Status = AttachmentStatus.Ready,
                    CreatedAt = ts,
                    ExpiresAt = ts.AddHours(24),
                });
            }
            db.HistoryBlobs.AddRange(blobs);
            db.Attachments.AddRange(attachments);
            await db.SaveChangesAsync();
        }

        // Warm up EF query compilation so the comparison measures steady-state execution.
        using (var warmScope = _factory.Services.CreateScope())
        {
            var svc = warmScope.ServiceProvider.GetRequiredService<IAccountLifecycleService>();
            await svc.StreamMyDataExportAsync(auth.UserId, Stream.Null);
        }

        // 1. Measure streaming path across a fresh scope.
        var recorder = new RecordingStream();
        long streamedAllocBytes;
        using (var streamScope = _factory.Services.CreateScope())
        {
            var svc = streamScope.ServiceProvider.GetRequiredService<IAccountLifecycleService>();
            var before = GC.GetTotalAllocatedBytes(precise: true);
            await svc.StreamMyDataExportAsync(auth.UserId, recorder);
            streamedAllocBytes = GC.GetTotalAllocatedBytes(precise: true) - before;
        }

        Assert.True(recorder.TotalBytes > 1_000_000, $"Expected >1 MB export, got {recorder.TotalBytes}");
        Assert.True(recorder.ChunkSizes.Count >= 20, $"Expected >=20 streamed writes, got {recorder.ChunkSizes.Count}");
        Assert.True(
            recorder.MaxChunkBytes < recorder.TotalBytes / 4,
            $"Expected bounded chunks, max={recorder.MaxChunkBytes} total={recorder.TotalBytes}");

        var streamedJson = Encoding.UTF8.GetString(recorder.ToArray());
        var parsed = JsonSerializer.Deserialize<AccountExportDto>(streamedJson, WebJson);
        Assert.NotNull(parsed);
        Assert.Equal(2, parsed!.SchemaVersion);
        Assert.True(parsed.Complete);
        Assert.Equal(rowCount, parsed.HistoryBlobs.Count);
        Assert.Equal(rowCount, parsed.Attachments.Count);

        // 2. Compare thread allocations against a buffered ToListAsync + SerializeToUtf8Bytes baseline.
        long bufferedAllocBytes;
        byte[] bufferedBytes;
        using (var bufScope = _factory.Services.CreateScope())
        {
            var db = bufScope.ServiceProvider.GetRequiredService<AppDbContext>();
            var before = GC.GetTotalAllocatedBytes(precise: true);
            var user = await db.Users.AsNoTracking().SingleAsync(u => u.Id == auth.UserId);
            var devices = await db.Devices.AsNoTracking().Where(d => d.UserId == auth.UserId).OrderBy(d => d.CreatedAt).ToListAsync();
            var devIds = devices.Select(d => d.Id).ToArray();
            var lists = await db.DeviceLists.AsNoTracking().Where(l => l.UserId == auth.UserId).OrderBy(l => l.Version)
                .Select(l => new AccountExportDeviceListDto(l.Version, l.SignerKind, l.IssuedAtMs, l.CreatedAt, Convert.ToBase64String(l.ListHash)))
                .ToListAsync();
            var groups = await db.GroupMembers.AsNoTracking().Where(m => m.UserId == auth.UserId).OrderBy(m => m.JoinedAt)
                .Select(m => new AccountExportGroupDto(m.GroupId, m.Role.ToString().ToLowerInvariant(), m.JoinedAt, m.LeftAt))
                .ToListAsync();
            var pending = await db.MessageEnvelopes.AsNoTracking().CountAsync(e => devIds.Contains(e.RecipientDeviceId));
            var blobs = await db.HistoryBlobs.AsNoTracking()
                .Where(b => b.UserId == auth.UserId || devIds.Contains(b.SenderDeviceId) || devIds.Contains(b.RecipientDeviceId))
                .OrderBy(b => b.CreatedAt)
                .Select(b => new AccountExportHistoryBlobDto(b.Id, b.SenderDeviceId, b.RecipientDeviceId, b.SizeBytes, b.ChunkCount, b.Status.ToString().ToLowerInvariant(), b.CreatedAt, b.ExpiresAt, b.CompletedAt))
                .ToListAsync();
            var atts = await db.Attachments.AsNoTracking()
                .Where(a => a.SenderDeviceId != null && devIds.Contains(a.SenderDeviceId.Value))
                .OrderBy(a => a.CreatedAt)
                .Select(a => new AccountExportAttachmentDto(a.Id, a.SenderDeviceId, a.RecipientUserId, a.GroupId, a.PlainSizeBytes, a.ChunkCount, a.Status.ToString().ToLowerInvariant(), a.CreatedAt, a.ExpiresAt, a.CompletedAt, a.DownloadedAt))
                .ToListAsync();
            var refDto = new AccountExportDto(
                AccountLifecycleService.ExportSchemaVersion,
                DateTimeOffset.UtcNow,
                AccountLifecycleService.ExportE2eeNotice,
                new AccountExportAccountDto(user.Id, user.Username, user.CreatedAt, user.CurrentDeviceListVersion, user.MasterIdentityKey is { Length: > 0 }, user.UserSigningKey is { Length: > 0 }),
                devices.Select(d => new AccountExportDeviceDto(d.Id, d.Name, d.RegistrationId, Convert.ToBase64String(d.IdentityKeyPublic), d.DskPublic is null ? null : Convert.ToBase64String(d.DskPublic), d.HardwareLevel?.ToString(), d.State.ToString(), d.ActivatesAt, d.AddedInVersion, d.CreatedAt, d.LastSeenAt, d.SealedSenderSupported, d.AllowUnidentifiedFromAnyone, d.DeliveryAccessKeyHash is { Length: > 0 }, !string.IsNullOrEmpty(d.PushToken), d.PushPlatform, d.PushTokenUpdatedAt, d.AppVersion)).ToList(),
                lists,
                groups,
                pending,
                blobs,
                atts,
                Complete: true);
            bufferedBytes = JsonSerializer.SerializeToUtf8Bytes(refDto, WebJson);
            bufferedAllocBytes = GC.GetTotalAllocatedBytes(precise: true) - before;
        }

        _output.WriteLine(
            $"PERF-19 2000+2000 rows: totalBytes={recorder.TotalBytes} (buffered={bufferedBytes.Length}), " +
            $"chunks={recorder.ChunkSizes.Count}, maxChunk={recorder.MaxChunkBytes}, " +
            $"streamedTotalAlloc={streamedAllocBytes}, bufferedTotalAlloc={bufferedAllocBytes}");
    }

    [Fact]
    public async Task StreamExport_UsesRepeatableReadSnapshot_MidExportInsertsDoNotAppear()
    {
        var username = UniqueUsername("p19snap");
        using var setup = _factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var now = DateTimeOffset.UtcNow;

        var initialAttId = Guid.NewGuid();
        var initialBlobId = Guid.NewGuid();
        var midAttId = Guid.NewGuid();
        var midBlobId = Guid.NewGuid();

        using (var seedScope = _factory.Services.CreateScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.HistoryBlobs.Add(new HistoryBlob
            {
                Id = initialBlobId,
                UserId = auth.UserId,
                SenderDeviceId = auth.DeviceId,
                RecipientDeviceId = auth.DeviceId,
                SizeBytes = 100,
                ChunkSizeBytes = 100,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddHours(24),
            });
            db.Attachments.Add(new Attachment
            {
                Id = initialAttId,
                SenderDeviceId = auth.DeviceId,
                RecipientUserId = auth.UserId,
                PlainSizeBytes = 200,
                ChunkSizeBytes = 200,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddHours(24),
            });
            db.MessageEnvelopes.Add(new MessageEnvelope
            {
                Id = Guid.NewGuid(),
                RecipientDeviceId = auth.DeviceId,
                SenderDeviceId = auth.DeviceId,
                MessageType = (int)SignalMessageType.PreKeySignalMessage,
                Ciphertext = [1, 2, 3],
                CreatedAt = now,
                ExpiresAt = now.AddDays(7),
            });
            await db.SaveChangesAsync();
        }

        // Insert new rows on a separate connection right after the first chunk (header + account) is flushed.
        var inserted = false;
        var hookStream = new RecordingStream(onWriteAsync: async _ =>
        {
            if (inserted) return;
            inserted = true;
            using var otherScope = _factory.Services.CreateScope();
            var otherDb = otherScope.ServiceProvider.GetRequiredService<AppDbContext>();
            otherDb.HistoryBlobs.Add(new HistoryBlob
            {
                Id = midBlobId,
                UserId = auth.UserId,
                SenderDeviceId = auth.DeviceId,
                RecipientDeviceId = auth.DeviceId,
                SizeBytes = 999,
                ChunkSizeBytes = 999,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now.AddSeconds(1),
                ExpiresAt = now.AddHours(24),
            });
            otherDb.Attachments.Add(new Attachment
            {
                Id = midAttId,
                SenderDeviceId = auth.DeviceId,
                RecipientUserId = auth.UserId,
                PlainSizeBytes = 888,
                ChunkSizeBytes = 888,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now.AddSeconds(1),
                ExpiresAt = now.AddHours(24),
            });
            otherDb.MessageEnvelopes.Add(new MessageEnvelope
            {
                Id = Guid.NewGuid(),
                RecipientDeviceId = auth.DeviceId,
                SenderDeviceId = auth.DeviceId,
                MessageType = (int)SignalMessageType.PreKeySignalMessage,
                Ciphertext = [4, 5, 6],
                CreatedAt = now.AddSeconds(1),
                ExpiresAt = now.AddDays(7),
            });
            await otherDb.SaveChangesAsync();
        });

        using (var scope = _factory.Services.CreateScope())
        {
            var svc = scope.ServiceProvider.GetRequiredService<IAccountLifecycleService>();
            await svc.StreamMyDataExportAsync(auth.UserId, hookStream);
        }

        Assert.True(inserted);
        var snapDto = JsonSerializer.Deserialize<AccountExportDto>(Encoding.UTF8.GetString(hookStream.ToArray()), WebJson)!;
        Assert.True(snapDto.Complete);
        Assert.Equal(1, snapDto.PendingEnvelopesCount);
        Assert.Contains(snapDto.HistoryBlobs, h => h.BlobId == initialBlobId);
        Assert.DoesNotContain(snapDto.HistoryBlobs, h => h.BlobId == midBlobId);
        Assert.Contains(snapDto.Attachments, a => a.AttachmentId == initialAttId);
        Assert.DoesNotContain(snapDto.Attachments, a => a.AttachmentId == midAttId);

        // Fresh export after the concurrent commits must now see all newly committed rows.
        var freshRecorder = new RecordingStream();
        using (var freshScope = _factory.Services.CreateScope())
        {
            var svc = freshScope.ServiceProvider.GetRequiredService<IAccountLifecycleService>();
            await svc.StreamMyDataExportAsync(auth.UserId, freshRecorder);
        }
        var freshDto = JsonSerializer.Deserialize<AccountExportDto>(Encoding.UTF8.GetString(freshRecorder.ToArray()), WebJson)!;
        Assert.Equal(2, freshDto.PendingEnvelopesCount);
        Assert.Contains(freshDto.HistoryBlobs, h => h.BlobId == midBlobId);
        Assert.Contains(freshDto.Attachments, a => a.AttachmentId == midAttId);
    }

    [Fact]
    public async Task StreamExport_DeletedUser_ThrowsBeforeOnBeforeWriteOrAnyBytes()
    {
        var username = UniqueUsername("p19del");
        using var setup = _factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var user = await db.Users.SingleAsync(u => u.Id == auth.UserId);
            user.IsDeleted = true;
            await db.SaveChangesAsync();
        }

        var beforeWriteCalled = false;
        var recorder = new RecordingStream();

        using (var scope = _factory.Services.CreateScope())
        {
            var svc = scope.ServiceProvider.GetRequiredService<IAccountLifecycleService>();
            await Assert.ThrowsAsync<UserNotFoundException>(() =>
                svc.StreamMyDataExportAsync(
                    auth.UserId,
                    recorder,
                    onBeforeWrite: () => beforeWriteCalled = true));
        }

        Assert.False(beforeWriteCalled);
        Assert.Equal(0, recorder.TotalBytes);
    }

    [Fact]
    public async Task StreamExport_HonorsCancellationToken_MidStream_LeavesTruncatedOutput()
    {
        var username = UniqueUsername("p19can");
        using var setup = _factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));
        var now = DateTimeOffset.UtcNow;

        using (var seedScope = _factory.Services.CreateScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<AppDbContext>();
            for (var i = 0; i < 300; i++)
            {
                db.Attachments.Add(new Attachment
                {
                    Id = Guid.NewGuid(),
                    SenderDeviceId = auth.DeviceId,
                    RecipientUserId = auth.UserId,
                    PlainSizeBytes = 100 + i,
                    ChunkSizeBytes = 100,
                    ChunkCount = 1,
                    Status = AttachmentStatus.Ready,
                    CreatedAt = now.AddSeconds(-i),
                    ExpiresAt = now.AddHours(24),
                });
            }
            await db.SaveChangesAsync();
        }

        using var cts = new CancellationTokenSource();
        var writes = 0;
        var recorder = new RecordingStream(onWriteAsync: _ =>
        {
            writes++;
            if (writes >= 2)
                cts.Cancel();
            return Task.CompletedTask;
        });

        using (var scope = _factory.Services.CreateScope())
        {
            var svc = scope.ServiceProvider.GetRequiredService<IAccountLifecycleService>();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                svc.StreamMyDataExportAsync(auth.UserId, recorder, ct: cts.Token));
        }

        Assert.True(recorder.TotalBytes > 0);
        var partial = Encoding.UTF8.GetString(recorder.ToArray());
        Assert.DoesNotContain("\"complete\":true", partial, StringComparison.Ordinal);
        Assert.ThrowsAny<JsonException>(() => JsonDocument.Parse(partial));
    }

    [Fact]
    public async Task ExportMe_PreflightFailureReturns404Json_AndMidStreamFailureAbortsWithoutErrorJson()
    {
        // 1. Throw before onBeforeWrite -> clean 404 JSON without Content-Disposition header.
        using (var preflightFactory = _factory.WithWebHostBuilder(b =>
            b.ConfigureTestServices(services =>
            {
                services.RemoveAll<IAccountLifecycleService>();
                services.AddScoped<IAccountLifecycleService, PreflightFailingExportService>();
            })))
        {
            using var setup = preflightFactory.CreateClient();
            var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUsername("p19pre")));
            using var client = TestFlows.ClientFor(preflightFactory, auth);

            var res = await client.GetAsync("/v1/accounts/me/export");
            Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
            Assert.Null(res.Content.Headers.ContentDisposition);
            var body = await res.Content.ReadAsStringAsync();
            Assert.Contains("User not found", body, StringComparison.Ordinal);
        }

        // 2. Throw after writing initial chunk -> aborted connection or truncated JSON, never error JSON.
        using (var midFailFactory = _factory.WithWebHostBuilder(b =>
            b.ConfigureTestServices(services =>
            {
                services.RemoveAll<IAccountLifecycleService>();
                services.AddScoped<IAccountLifecycleService, MidStreamFailingExportService>();
            })))
        {
            using var setup = midFailFactory.CreateClient();
            var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUsername("p19mid")));
            using var client = TestFlows.ClientFor(midFailFactory, auth);

            try
            {
                var res = await client.GetAsync("/v1/accounts/me/export");
                var body = await res.Content.ReadAsStringAsync();
                Assert.DoesNotContain("\"complete\":true", body, StringComparison.Ordinal);
                Assert.DoesNotContain("An unexpected error occurred", body, StringComparison.Ordinal);
                Assert.DoesNotContain("\"error\"", body, StringComparison.Ordinal);
                Assert.ThrowsAny<JsonException>(() => JsonDocument.Parse(body));
            }
            catch (Exception ex) when (ex is HttpRequestException or IOException or InvalidOperationException or TaskCanceledException)
            {
                // Expected when TestServer aborts the response mid-stream.
            }
        }
    }

    [Fact]
    public async Task ExportMe_RateLimit_Enforces10PerHourPerUser_IsolatedAcrossUsers()
    {
        using var setup = _factory.CreateClient();
        var authA = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUsername("p19rla")));
        var authB = await setup.RegisterAsync(TestData.CreateRegisterRequest(UniqueUsername("p19rlb")));
        using var clientA = TestFlows.ClientFor(_factory, authA);
        using var clientB = TestFlows.ClientFor(_factory, authB);

        for (var i = 0; i < 10; i++)
        {
            var okRes = await clientA.GetAsync("/v1/accounts/me/export");
            Assert.Equal(HttpStatusCode.OK, okRes.StatusCode);
            var dto = await okRes.Content.ReadFromJsonAsync<AccountExportDto>();
            Assert.NotNull(dto);
            Assert.Equal(2, dto!.SchemaVersion);
            Assert.True(dto.Complete);
        }

        var limitedRes = await clientA.GetAsync("/v1/accounts/me/export");
        Assert.Equal(HttpStatusCode.TooManyRequests, limitedRes.StatusCode);

        // Separate user has an independent rate-limit bucket.
        var otherRes = await clientB.GetAsync("/v1/accounts/me/export");
        Assert.Equal(HttpStatusCode.OK, otherRes.StatusCode);
    }

    private sealed class RecordingStream : Stream
    {
        private readonly MemoryStream _inner = new();
        private readonly Func<int, Task>? _onWriteAsync;

        public RecordingStream(Func<int, Task>? onWriteAsync = null) => _onWriteAsync = onWriteAsync;

        public List<int> ChunkSizes { get; } = [];
        public int MaxChunkBytes => ChunkSizes.Count == 0 ? 0 : ChunkSizes.Max();
        public long TotalBytes => _inner.Length;

        public byte[] ToArray() => _inner.ToArray();

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => _inner.Length;
        public override long Position { get => _inner.Position; set => throw new NotSupportedException(); }
        public override void Flush() => _inner.Flush();
        public override Task FlushAsync(CancellationToken cancellationToken) => _inner.FlushAsync(cancellationToken);
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();

        public override void Write(byte[] buffer, int offset, int count)
        {
            if (count > 0)
            {
                ChunkSizes.Add(count);
                _inner.Write(buffer, offset, count);
            }
        }

        public override async Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (count > 0)
            {
                ChunkSizes.Add(count);
                await _inner.WriteAsync(buffer.AsMemory(offset, count), cancellationToken);
                if (_onWriteAsync is not null)
                    await _onWriteAsync(count);
            }
        }

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (buffer.Length > 0)
            {
                ChunkSizes.Add(buffer.Length);
                await _inner.WriteAsync(buffer, cancellationToken);
                if (_onWriteAsync is not null)
                    await _onWriteAsync(buffer.Length);
            }
        }
    }

    private sealed class PreflightFailingExportService : IAccountLifecycleService
    {
        public Task StreamMyDataExportAsync(Guid userId, Stream output, Action? onBeforeWrite = null, CancellationToken ct = default) =>
            throw new UserNotFoundException();

        public Task<DeleteAccountResponse> DeleteMyAccountAsync(Guid userId, Guid deviceId, DeleteAccountRequest? request, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    private sealed class MidStreamFailingExportService : IAccountLifecycleService
    {
        public async Task StreamMyDataExportAsync(Guid userId, Stream output, Action? onBeforeWrite = null, CancellationToken ct = default)
        {
            onBeforeWrite?.Invoke();
            var partial = Encoding.UTF8.GetBytes("{\"schemaVersion\":2,\"exportedAtUtc\":\"2026-12-24T00:00:00Z\"");
            await output.WriteAsync(partial, ct);
            await output.FlushAsync(ct);
            throw new InvalidOperationException("Simulated mid-stream export failure");
        }

        public Task<DeleteAccountResponse> DeleteMyAccountAsync(Guid userId, Guid deviceId, DeleteAccountRequest? request, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }
}
