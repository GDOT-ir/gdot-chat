using System.Collections.Concurrent;
using System.Reflection;
using System.Security.Claims;
using System.Text.RegularExpressions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Background;
using GdotChat.Infrastructure.Security;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace GdotChat.Tests.Performance;

/// <summary>
/// PERF-35 (Option 1): purge workers suppress OperationCanceledException during graceful shutdown
/// while still logging genuine failures, and JwtTokenService reuses a single thread-safe
/// JsonWebTokenHandler while preserving exact claim/rotation/jti validation semantics.
/// </summary>
public sealed class Perf35WorkerAndJwtGuardTests
{
    private sealed class RecordingLogger<T> : ILogger<T>
    {
        public ConcurrentQueue<(LogLevel Level, string Message, Exception? Exception)> Entries { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) =>
            Entries.Enqueue((logLevel, formatter(state, exception), exception));
    }

    public class PurgeOnlyProxy<T> : DispatchProxy where T : class
    {
        private Func<CancellationToken, Task<int>> _purge = _ => Task.FromResult(0);
        public static T Create(Func<CancellationToken, Task<int>> purge)
        {
            var proxy = Create<T, PurgeOnlyProxy<T>>();
            ((PurgeOnlyProxy<T>)(object)proxy)._purge = purge;
            return proxy;
        }
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            if (targetMethod?.Name == "PurgeExpiredAsync")
                return _purge(args is { Length: > 0 } && args[0] is CancellationToken ct ? ct : CancellationToken.None);
            throw new NotSupportedException(targetMethod?.Name);
        }
    }

    [Fact]
    public async Task EnvelopePurgeWorker_LogsNoError_WhenCancelledOnShutdown_AndLogsRealFailures()
    {
        var cancelLogger = new RecordingLogger<EnvelopePurgeWorker>();
        var cancelCalled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelServices = new ServiceCollection()
            .AddSingleton<IMessageRelayService>(PurgeOnlyProxy<IMessageRelayService>.Create(ct =>
            {
                cancelCalled.TrySetResult();
                throw new OperationCanceledException(ct);
            }))
            .BuildServiceProvider();

        using (var cts = new CancellationTokenSource())
        {
            var worker = new EnvelopePurgeWorker(cancelServices, cancelLogger);
            await worker.StartAsync(cts.Token);
            await cancelCalled.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await cts.CancelAsync();
            await worker.StopAsync(CancellationToken.None);
        }
        Assert.DoesNotContain(cancelLogger.Entries, e => e.Level >= LogLevel.Error);

        var errLogger = new RecordingLogger<EnvelopePurgeWorker>();
        var errLogged = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var errServices = new ServiceCollection()
            .AddSingleton<IMessageRelayService>(PurgeOnlyProxy<IMessageRelayService>.Create(_ =>
            {
                errLogged.TrySetResult();
                throw new InvalidOperationException("boom-envelope");
            }))
            .BuildServiceProvider();

        using (var cts = new CancellationTokenSource())
        {
            var worker = new EnvelopePurgeWorker(errServices, errLogger);
            await worker.StartAsync(cts.Token);
            await errLogged.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Task.Delay(50);
            await cts.CancelAsync();
            await worker.StopAsync(CancellationToken.None);
        }
        Assert.Contains(errLogger.Entries, e => e.Level == LogLevel.Error);
    }

    [Fact]
    public async Task AttachmentPurgeWorker_LogsNoError_WhenCancelledOnShutdown_AndLogsRealFailures()
    {
        var cancelLogger = new RecordingLogger<AttachmentPurgeWorker>();
        var cancelCalled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelServices = new ServiceCollection()
            .AddSingleton<IAttachmentService>(PurgeOnlyProxy<IAttachmentService>.Create(ct =>
            {
                cancelCalled.TrySetResult();
                throw new OperationCanceledException(ct);
            }))
            .BuildServiceProvider();

        using (var cts = new CancellationTokenSource())
        {
            var worker = new AttachmentPurgeWorker(cancelServices, cancelLogger);
            await worker.StartAsync(cts.Token);
            await cancelCalled.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await cts.CancelAsync();
            await worker.StopAsync(CancellationToken.None);
        }
        Assert.DoesNotContain(cancelLogger.Entries, e => e.Level >= LogLevel.Error);

        var errLogger = new RecordingLogger<AttachmentPurgeWorker>();
        var errLogged = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var errServices = new ServiceCollection()
            .AddSingleton<IAttachmentService>(PurgeOnlyProxy<IAttachmentService>.Create(_ =>
            {
                errLogged.TrySetResult();
                throw new InvalidOperationException("boom-attachment");
            }))
            .BuildServiceProvider();

        using (var cts = new CancellationTokenSource())
        {
            var worker = new AttachmentPurgeWorker(errServices, errLogger);
            await worker.StartAsync(cts.Token);
            await errLogged.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Task.Delay(50);
            await cts.CancelAsync();
            await worker.StopAsync(CancellationToken.None);
        }
        Assert.Contains(errLogger.Entries, e => e.Level == LogLevel.Error);
    }

    [Fact]
    public async Task JwtTokenService_ReusesHandler_PreservesClaims_AndValidatesConcurrently()
    {
        var opts = Options.Create(new JwtOptions
        {
            Issuer = "gdot-test-issuer",
            Audience = "gdot-test-aud",
            SigningKey = "perf35-current-signing-key-with-plenty-of-entropy-123456",
            PreviousSigningKey = "perf35-previous-signing-key-with-plenty-of-entropy-654321",
            AccessTokenMinutes = 15,
            NotifyTokenDays = 7,
        });
        var oldOpts = Options.Create(new JwtOptions
        {
            Issuer = opts.Value.Issuer,
            Audience = opts.Value.Audience,
            SigningKey = opts.Value.PreviousSigningKey!,
            AccessTokenMinutes = 15,
            NotifyTokenDays = 7,
        });

        var svc = new JwtTokenService(opts);
        var oldSvc = new JwtTokenService(oldOpts);
        var user = new User { Id = Guid.NewGuid(), Username = "perf35_user" };
        var device = new Device { Id = Guid.NewGuid(), UserId = user.Id };

        var access = svc.CreateAccessToken(user, device, [AuthScopes.Messages]);
        var notify = svc.CreateNotifyToken(user, device);
        var rotatedOld = oldSvc.CreateAccessToken(user, device);

        var principal = svc.ValidateAccessToken(access);
        Assert.Equal(user.Id.ToString(), principal.FindFirst(ClaimTypes.NameIdentifier)?.Value);
        Assert.Equal(device.Id.ToString(), principal.FindFirst("device_id")?.Value);
        Assert.Equal(AuthScopes.Messages, principal.FindFirst(AuthScopes.ClaimType)?.Value);
        Assert.True(Guid.TryParseExact(principal.FindFirst(JwtRegisteredClaimNames.Jti)?.Value, "N", out _));

        // Notify token & previous-key grace rotation both still validate.
        var notifyPrincipal = svc.ValidateAccessToken(notify);
        Assert.Equal(AuthScopes.Notify, notifyPrincipal.FindFirst(AuthScopes.ClaimType)?.Value);
        Assert.NotNull(svc.ValidateAccessToken(rotatedOld));

        // Tampered token is rejected.
        var tampered = access[..^2] + (access.EndsWith("aa", StringComparison.Ordinal) ? "bb" : "aa");
        Assert.ThrowsAny<SecurityTokenException>(() => svc.ValidateAccessToken(tampered));

        // Concurrent validation across 16 parallel tasks succeeds without races.
        var tasks = Enumerable.Range(0, 16).Select(_ => Task.Run(() =>
        {
            var tok = svc.CreateAccessToken(user, device);
            var p = svc.ValidateAccessToken(tok);
            Assert.Equal(user.Id.ToString(), p.FindFirst(ClaimTypes.NameIdentifier)?.Value);
        }));
        await Task.WhenAll(tasks);
    }

    [Fact]
    public void StaticGuard_PurgeWorkersFilterCancellation_AndJwtReusesJsonWebTokenHandler()
    {
        var root = FindRepoRoot();
        var bgDir = Path.Combine(root, "server/GdotChat.Infrastructure/Background");
        var workers = Directory.GetFiles(bgDir, "*PurgeWorker.cs");
        Assert.True(workers.Length >= 3, "Expected at least 3 *PurgeWorker.cs files");
        foreach (var file in workers)
        {
            var src = File.ReadAllText(file);
            if (src.Contains("catch (Exception", StringComparison.Ordinal))
            {
                var hasWhenFilter = Regex.IsMatch(src, @"catch\s*\(Exception\s+\w+\)\s*when\s*\(\w+\s+is\s+not\s+OperationCanceledException\)");
                var hasPriorCancelCatch = Regex.IsMatch(src, @"catch\s*\(OperationCanceledException\b[\s\S]{0,200}catch\s*\(Exception\b");
                Assert.True(hasWhenFilter || hasPriorCancelCatch, $"{Path.GetFileName(file)} catches Exception without filtering OperationCanceledException");
            }
        }

        var jwtSrc = File.ReadAllText(Path.Combine(root, "server/GdotChat.Infrastructure/Security/JwtTokenService.cs"));
        Assert.Contains("JsonWebTokenHandler", jwtSrc);
        Assert.DoesNotContain("new JwtSecurityTokenHandler(", jwtSrc);
        Assert.Single(Regex.Matches(jwtSrc, @"new\s*\(\)|new\s+JsonWebTokenHandler\s*\("));
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (Directory.Exists(Path.Combine(dir.FullName, "server")) &&
                File.Exists(Path.Combine(dir.FullName, "package.json")))
                return dir.FullName;
            dir = dir.Parent;
        }
        throw new DirectoryNotFoundException("Could not locate repo root from " + AppContext.BaseDirectory);
    }
}
