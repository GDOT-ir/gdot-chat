using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using GdotChat.Api.Middleware;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-39 Option 2 tests:
///  - ExceptionHandlingMiddleware aborts without appending JSON or changing status when a stream
///    fails after Response.HasStarted is true, while logging the error.
///  - Pre-start exceptions still return clean JSON with the expected status code.
///  - Real AttachmentsController chunk download failing mid-stream aborts without JSON corruption.
///  - EnforceBodySizeLimitAttribute does not overwrite an already-started response on 413.
///  - Rate-limiter OnRejected still emits 429 + Retry-After pre-start and is a no-op if HasStarted.
/// </summary>
[Collection("Integration")]
public sealed class ExceptionHandlingMidStreamSec39Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public ExceptionHandlingMidStreamSec39Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private sealed class RecordingLoggerProvider : ILoggerProvider
    {
        public ConcurrentQueue<(LogLevel Level, string Message, Exception? Exception)> Entries { get; } = new();
        public ILogger CreateLogger(string categoryName) => new RecordingLogger(Entries);
        public void Dispose() { }

        private sealed class RecordingLogger : ILogger
        {
            private readonly ConcurrentQueue<(LogLevel, string, Exception?)> _entries;
            public RecordingLogger(ConcurrentQueue<(LogLevel, string, Exception?)> entries) => _entries = entries;
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;
            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
                => _entries.Enqueue((logLevel, formatter(state, exception), exception));
        }
    }

    private sealed class FaultingAttachmentStorage : IAttachmentStorage
    {
        private readonly IAttachmentStorage _inner;
        private readonly Guid _faultAttachmentId;
        public byte[] PartialBytes { get; } = [0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02, 0x03, 0x04];

        public FaultingAttachmentStorage(IAttachmentStorage inner, Guid faultAttachmentId)
        {
            _inner = inner;
            _faultAttachmentId = faultAttachmentId;
        }

        public Task PutChunkAsync(Guid attachmentId, int chunkIndex, Stream ciphertext, long sizeBytes, CancellationToken ct = default)
            => _inner.PutChunkAsync(attachmentId, chunkIndex, ciphertext, sizeBytes, ct);

        public async Task GetChunkAsync(Guid attachmentId, int chunkIndex, Stream destination, CancellationToken ct = default)
        {
            if (attachmentId == _faultAttachmentId)
            {
                await destination.WriteAsync(PartialBytes, ct);
                await destination.FlushAsync(ct);
                throw new IOException("simulated mid-stream storage failure");
            }
            await _inner.GetChunkAsync(attachmentId, chunkIndex, destination, ct);
        }

        public Task<bool> ChunkExistsAsync(Guid attachmentId, int chunkIndex, CancellationToken ct = default)
            => _inner.ChunkExistsAsync(attachmentId, chunkIndex, ct);

        public Task<long?> GetChunkSizeAsync(Guid attachmentId, int chunkIndex, CancellationToken ct = default)
            => _inner.GetChunkSizeAsync(attachmentId, chunkIndex, ct);

        public Task<IReadOnlyList<StoredChunkInfo>> ListChunksAsync(Guid attachmentId, int chunkCount, CancellationToken ct = default)
            => _inner.ListChunksAsync(attachmentId, chunkCount, ct);

        public Task DeleteAttachmentAsync(Guid attachmentId, int chunkCount, CancellationToken ct = default)
            => _inner.DeleteAttachmentAsync(attachmentId, chunkCount, ct);
    }

    private sealed class StartedResponseFeature : IHttpResponseFeature
    {
        public int StatusCode { get; set; } = StatusCodes.Status200OK;
        public string? ReasonPhrase { get; set; }
        public IHeaderDictionary Headers { get; set; } = new HeaderDictionary();
        public Stream Body { get; set; } = new MemoryStream();
        public bool HasStarted => true;
        public void OnStarting(Func<object, Task> callback, object state) { }
        public void OnCompleted(Func<object, Task> callback, object state) { }
    }

    private sealed class RecordingLifetimeFeature : IHttpRequestLifetimeFeature
    {
        public bool Aborted { get; private set; }
        public CancellationToken RequestAborted { get; set; } = CancellationToken.None;
        public void Abort() => Aborted = true;
    }

    private static DefaultHttpContext CreateStartedContext()
    {
        var features = new FeatureCollection();
        var responseFeature = new StartedResponseFeature();
        var lifetimeFeature = new RecordingLifetimeFeature();
        features.Set<IHttpResponseFeature>(responseFeature);
        features.Set<IHttpResponseBodyFeature>(new StreamResponseBodyFeature(responseFeature.Body));
        features.Set<IHttpRequestLifetimeFeature>(lifetimeFeature);
        features.Set<IHttpRequestFeature>(new HttpRequestFeature());
        return new DefaultHttpContext(features);
    }

    [Fact]
    public async Task ExceptionHandlingMiddleware_MidStreamThrow_LogsAndAborts_WithoutAppendingJson()
    {
        var logs = new RecordingLoggerProvider();
        var aborted = false;

        using var host = await new HostBuilder()
            .ConfigureWebHost(web =>
            {
                web.UseTestServer();
                web.ConfigureLogging(lb => { lb.ClearProviders(); lb.AddProvider(logs); });
                web.Configure(app =>
                {
                    app.Use((ctx, next) =>
                    {
                        var inner = ctx.Features.Get<IHttpRequestLifetimeFeature>()!;
                        ctx.Features.Set<IHttpRequestLifetimeFeature>(new SpyLifetimeFeature(inner, () => aborted = true));
                        return next(ctx);
                    });
                    app.UseMiddleware<ExceptionHandlingMiddleware>();
                    app.Run(async ctx =>
                    {
                        if (ctx.Request.Path == "/stream-fail")
                        {
                            ctx.Response.StatusCode = StatusCodes.Status200OK;
                            ctx.Response.ContentType = "application/octet-stream";
                            await ctx.Response.Body.WriteAsync(new byte[] { 0x01, 0x02, 0x03, 0x04 });
                            await ctx.Response.Body.FlushAsync();
                            throw new InvalidOperationException("boom-mid-stream");
                        }
                        if (ctx.Request.Path == "/prestart-404")
                        {
                            throw new UserNotFoundException();
                        }
                        throw new InvalidOperationException("boom-prestart");
                    });
                });
            })
            .StartAsync();

        var client = host.GetTestClient();

        // 1. Mid-stream failure: aborted, logged, no JSON appended.
        Exception? streamEx = null;
        byte[]? partial = null;
        try
        {
            using var res = await client.GetAsync("/stream-fail", HttpCompletionOption.ResponseHeadersRead);
            partial = await res.Content.ReadAsByteArrayAsync();
        }
        catch (Exception ex)
        {
            streamEx = ex;
        }

        Assert.True(aborted, "Expected HttpContext.Abort() to be called on mid-stream failure.");
        Assert.NotNull(streamEx);
        if (partial is not null)
        {
            var text = System.Text.Encoding.UTF8.GetString(partial);
            Assert.DoesNotContain("error", text);
        }
        Assert.Contains(logs.Entries, e => e.Level == LogLevel.Error && e.Exception?.Message == "boom-mid-stream");

        // 2. Pre-start domain error -> clean 404 JSON.
        using (var notFound = await client.GetAsync("/prestart-404"))
        {
            Assert.Equal(HttpStatusCode.NotFound, notFound.StatusCode);
            Assert.Equal("application/json", notFound.Content.Headers.ContentType?.MediaType);
            using var doc = JsonDocument.Parse(await notFound.Content.ReadAsStringAsync());
            Assert.True(doc.RootElement.TryGetProperty("error", out _));
        }

        // 3. Pre-start unexpected error -> clean 500 JSON.
        using (var err = await client.GetAsync("/prestart-500"))
        {
            Assert.Equal(HttpStatusCode.InternalServerError, err.StatusCode);
            Assert.Equal("application/json", err.Content.Headers.ContentType?.MediaType);
            using var doc = JsonDocument.Parse(await err.Content.ReadAsStringAsync());
            Assert.Equal("An unexpected error occurred", doc.RootElement.GetProperty("error").GetString());
        }
    }

    private sealed class SpyLifetimeFeature : IHttpRequestLifetimeFeature
    {
        private readonly IHttpRequestLifetimeFeature _inner;
        private readonly Action _onAbort;
        public SpyLifetimeFeature(IHttpRequestLifetimeFeature inner, Action onAbort)
        {
            _inner = inner;
            _onAbort = onAbort;
        }
        public CancellationToken RequestAborted { get => _inner.RequestAborted; set => _inner.RequestAborted = value; }
        public void Abort()
        {
            _onAbort();
            _inner.Abort();
        }
    }

    [Fact]
    public async Task RealAttachmentsController_MidStreamFailure_AbortsWithoutAppendingJson_AndLogs()
    {
        var faultId = Guid.NewGuid();
        var logs = new RecordingLoggerProvider();

        using var factory = _factory.WithWebHostBuilder(builder =>
        {
            builder.ConfigureLogging(lb => lb.AddProvider(logs));
            builder.ConfigureTestServices(services =>
            {
                var orig = services.LastOrDefault(d => d.ServiceType == typeof(IAttachmentStorage));
                services.RemoveAll<IAttachmentStorage>();
                services.AddSingleton<IAttachmentStorage>(sp =>
                {
                    var inner = orig?.ImplementationInstance as IAttachmentStorage
                        ?? (orig?.ImplementationFactory?.Invoke(sp) as IAttachmentStorage)
                        ?? new GdotChat.Infrastructure.Storage.InMemoryAttachmentStorage();
                    return new FaultingAttachmentStorage(inner, faultId);
                });
            });
        });

        var userA = $"sec39_a_{Guid.NewGuid():N}"[..22].ToLowerInvariant();
        var userB = $"sec39_b_{Guid.NewGuid():N}"[..22].ToLowerInvariant();
        using var setup = factory.CreateClient();
        var authA = await setup.RegisterAsync(TestData.CreateRegisterRequest(userA));
        var authB = await setup.RegisterAsync(TestData.CreateRegisterRequest(userB));

        var dlTokRaw = System.Security.Cryptography.RandomNumberGenerator.GetBytes(32);
        var dlTok = Convert.ToBase64String(dlTokRaw);
        var dlTokHash = System.Security.Cryptography.SHA256.HashData(dlTokRaw);
        var now = DateTimeOffset.UtcNow;
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.Attachments.Add(new Attachment
            {
                Id = faultId,
                SenderDeviceId = authA.DeviceId,
                DownloadTokenHash = dlTokHash,
                RecipientUserId = authB.UserId,
                PlainSizeBytes = 1024,
                ChunkSizeBytes = 1024,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = now,
                ExpiresAt = now.AddDays(1),
            });
            await db.SaveChangesAsync();
        }

        using var clientB = TestFlows.ClientFor(factory, authB);
        Exception? readEx = null;
        string? bodyText = null;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, $"/v1/attachments/{faultId}/chunks/0/anonymous");
            req.Headers.Add("X-Gdot-Download-Token", dlTok);
            using var res = await factory.CreateClient().SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
            bodyText = await res.Content.ReadAsStringAsync();
        }
        catch (Exception ex)
        {
            readEx = ex;
        }

        Assert.NotNull(readEx);
        if (bodyText is not null)
            Assert.DoesNotContain("An unexpected error occurred", bodyText);
        Assert.Contains(logs.Entries, e =>
            e.Level == LogLevel.Error
            && e.Exception is IOException io
            && io.Message.Contains("simulated mid-stream storage failure"));
    }

    [Fact]
    public async Task EnforceBodySizeLimitAttribute_DoesNotOverwriteStartedResponse_On413()
    {
        var attr = new EnforceBodySizeLimitAttribute(16);

        // Case 1: ContentLength > MaxBytes when HasStarted => aborts, leaves Result null.
        var ctx1 = CreateStartedContext();
        ctx1.Request.ContentLength = 64;
        var rec1 = (RecordingLifetimeFeature)ctx1.Features.Get<IHttpRequestLifetimeFeature>()!;
        var actionCtx1 = new ActionContext(ctx1, new RouteData(), new ActionDescriptor());
        var execCtx1 = new ResourceExecutingContext(actionCtx1, [], []);
        await attr.OnResourceExecutionAsync(execCtx1, () => Task.FromResult(new ResourceExecutedContext(actionCtx1, [])));
        Assert.Null(execCtx1.Result);
        Assert.True(rec1.Aborted);

        // Case 2: BadHttpRequestException(413) thrown after HasStarted => propagates so ExceptionHandlingMiddleware aborts.
        var ctx2 = CreateStartedContext();
        var actionCtx2 = new ActionContext(ctx2, new RouteData(), new ActionDescriptor());
        var execCtx2 = new ResourceExecutingContext(actionCtx2, [], []);
        await Assert.ThrowsAsync<BadHttpRequestException>(() =>
            attr.OnResourceExecutionAsync(
                execCtx2,
                () => Task.FromException<ResourceExecutedContext>(
                    new BadHttpRequestException("too big", StatusCodes.Status413PayloadTooLarge))));
        Assert.Null(execCtx2.Result);
    }

    [Fact]
    public async Task RateLimiter_OnRejected_Returns429PreStart_AndIsNoOpWhenHasStarted()
    {
        using var rlFactory = _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("RateLimits:AuthLoginPermitLimit", "1");
            builder.UseSetting("RateLimits:AuthLoginWindowSeconds", "3600");
        });

        // 1. Pre-start rate limit rejection still returns 429 with Retry-After.
        using var client = rlFactory.CreateClient();
        using (var first = await client.PostAsJsonAsync("/v1/auth/challenge", new { deviceId = Guid.NewGuid() }))
            Assert.NotEqual(HttpStatusCode.TooManyRequests, first.StatusCode);

        using (var second = await client.PostAsJsonAsync("/v1/auth/challenge", new { deviceId = Guid.NewGuid() }))
        {
            Assert.Equal(HttpStatusCode.TooManyRequests, second.StatusCode);
            Assert.True(second.Headers.Contains("Retry-After"));
        }

        // 2. Directly invoke the real registered OnRejected callback with HasStarted == true.
        var rlOptions = rlFactory.Services.GetRequiredService<IOptions<RateLimiterOptions>>().Value;
        Assert.NotNull(rlOptions.OnRejected);
        var started = CreateStartedContext();
        started.Response.StatusCode = StatusCodes.Status200OK;
        var rejectedCtx = new OnRejectedContext
        {
            HttpContext = started,
            Lease = new DummyRejectedLease(),
        };
        await rlOptions.OnRejected!(rejectedCtx, CancellationToken.None);
        Assert.Equal(StatusCodes.Status200OK, started.Response.StatusCode);
        Assert.False(started.Response.Headers.ContainsKey("Retry-After"));
    }

    private sealed class DummyRejectedLease : System.Threading.RateLimiting.RateLimitLease
    {
        public override bool IsAcquired => false;
        public override IEnumerable<string> MetadataNames => [];
        public override bool TryGetMetadata(string metadataName, out object? metadata)
        {
            metadata = null;
            return false;
        }
    }

    [Fact]
    public void SourceGuard_AllErrorWriters_CheckResponseHasStarted()
    {
        var apiRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "GdotChat.Api"));

        var exMw = File.ReadAllText(Path.Combine(apiRoot, "Middleware", "ExceptionHandlingMiddleware.cs"));
        Assert.Contains("if (context.Response.HasStarted)", exMw);
        Assert.Contains("context.Abort();", exMw);

        var bodyMw = File.ReadAllText(Path.Combine(apiRoot, "Security", "GlobalRequestBodySizeMiddleware.cs"));
        Assert.Contains("if (context.Response.HasStarted)", bodyMw);
        Assert.Contains("context.Abort();", bodyMw);

        var bodyAttr = File.ReadAllText(Path.Combine(apiRoot, "Security", "EnforceBodySizeLimitAttribute.cs"));
        Assert.Contains("context.HttpContext.Response.HasStarted", bodyAttr);

        var verMw = File.ReadAllText(Path.Combine(apiRoot, "Middleware", "ClientVersionGateMiddleware.cs"));
        Assert.Contains("if (context.Response.HasStarted)", verMw);

        var programCs = File.ReadAllText(Path.Combine(apiRoot, "Program.cs"));
        Assert.Contains("if (context.HttpContext.Response.HasStarted)", programCs);
    }
}

