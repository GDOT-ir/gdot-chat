using StackExchange.Redis;
using GdotChat.Infrastructure.Hubs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Security;
using GdotChat.Application.Services;
using GdotChat.Infrastructure.Background;
using GdotChat.Infrastructure.Notifications;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Infrastructure.Push;
using GdotChat.Infrastructure.Security;
using GdotChat.Infrastructure.Storage;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Minio;

namespace GdotChat.Infrastructure;

public static class DependencyInjection
{
    public static IServiceCollection AddInfrastructure(
        this IServiceCollection services,
        IConfiguration configuration,
        IHostEnvironment environment)
    {
        var isTesting = environment.IsEnvironment("Testing");

        var connectionString = configuration.GetConnectionString("Default");
        if (string.IsNullOrWhiteSpace(connectionString))
        {
            throw new InvalidOperationException(
                "ConnectionStrings:Default is missing. Set env ConnectionStrings__Default "
                + "(include Password=...) or user-secrets. See server/README.md.");
        }

        if (!isTesting && !ConnectionStringHasPassword(connectionString))
        {
            throw new InvalidOperationException(
                "ConnectionStrings:Default must include a non-empty Password. "
                + "Provide the full connection string via env ConnectionStrings__Default "
                + "or user-secrets — do not commit DB passwords. See server/README.md.");
        }

        // PERF-14: typed pool/timeout settings + privacy-safe slow-query interceptor.
        services.Configure<DatabaseOptions>(configuration.GetSection(DatabaseOptions.SectionName));
        var databaseOptions = configuration.GetSection(DatabaseOptions.SectionName).Get<DatabaseOptions>()
            ?? new DatabaseOptions();
        var effectiveConnectionString = NpgsqlConnectionStringHelper.ApplyDefaults(
            connectionString, databaseOptions, isTesting);

        services.AddSingleton<GdotChat.Infrastructure.Observability.DbSlowQueryMetrics>();
        services.AddSingleton<SlowQueryInterceptor>();

        services.AddDbContext<AppDbContext>((sp, options) =>
        {
            options.UseNpgsql(
                effectiveConnectionString,
                npgsql => npgsql.CommandTimeout(databaseOptions.GetNormalizedCommandTimeoutSeconds()));
            options.AddInterceptors(sp.GetRequiredService<SlowQueryInterceptor>());
        });

        services.AddScoped<DbContext>(sp => sp.GetRequiredService<AppDbContext>());

        services.AddScoped<IAuthService, AuthService>();
        services.AddScoped<IUserService, UserService>();
        services.AddScoped<IDeviceService, DeviceService>();
        services.AddScoped<IMessageRelayService, MessageRelayService>();
        services.AddScoped<ISealedSenderService, SealedSenderService>();
        services.AddSingleton<ISealedRecipientRateLimiter, SealedRecipientRateLimiter>();
        services.AddScoped<IGroupService, GroupService>();
        services.AddScoped<ISessionResetService, SessionResetService>();
        services.AddScoped<IAttachmentService, AttachmentService>();
        services.AddScoped<IHistoryBlobService, HistoryBlobService>();
        // Phase 1 identity (IKtSigner is registered by the API host).
        services.AddScoped<GdotChat.Application.Identity.IDeviceListService, GdotChat.Application.Identity.DeviceListService>();
        services.AddScoped<GdotChat.Application.Transparency.IKtService, GdotChat.Application.Transparency.KtService>();
        services.AddScoped<GdotChat.Application.Transparency.IKtLog>(sp => sp.GetRequiredService<GdotChat.Application.Transparency.IKtService>());
        services.AddSingleton<GdotChat.Application.Transparency.KtForkHook>();
        services.AddSingleton<GdotChat.Application.Transparency.IKtNodeCache>(sp =>
            new GdotChat.Application.Transparency.BoundedKtNodeCache(
                sp.GetService<Microsoft.Extensions.Options.IOptions<GdotChat.Application.Options.KtOptions>>()?.Value.NodeCacheCapacity
                ?? GdotChat.Application.Transparency.BoundedKtNodeCache.DefaultCapacity));
        services.AddSingleton<GdotChat.Application.Services.GroupMembershipHideHook>();
        services.AddSingleton<GdotChat.Application.Identity.IdentityClock>();
        services.AddScoped<GdotChat.Application.Identity.ILinkSessionService, GdotChat.Application.Identity.LinkSessionService>();
        services.AddScoped<IJwtTokenService, JwtTokenService>();
        services.AddSingleton<IRefreshSuccessorProtector, RefreshSuccessorProtector>();
        // Singleton: only depends on IHubContext; must be safe for EnvelopeNotifyWorker.
        services.AddSingleton<IPushTokenStore, PostgresPushTokenStore>();
        var pushOptions = configuration.GetSection(PushOptions.SectionName).Get<PushOptions>() ?? new PushOptions();
        var hasFcm = pushOptions.FcmEnabled
            && !string.IsNullOrWhiteSpace(pushOptions.FcmServiceAccountPath)
            && File.Exists(pushOptions.FcmServiceAccountPath);
        var hasApns = pushOptions.Apns.HasRequiredSettings();
        if (hasFcm || hasApns)
        {
            services.AddSingleton<IPushDispatcher>(sp =>
            {
                IPushDispatcher? fcm = hasFcm
                    ? new FcmPushDispatcher(
                        pushOptions,
                        sp.GetRequiredService<Microsoft.Extensions.Logging.ILogger<FcmPushDispatcher>>())
                    : null;
                IPushDispatcher? apns = hasApns
                    ? new ApnsPushDispatcher(
                        pushOptions.Apns,
                        sp.GetRequiredService<Microsoft.Extensions.Logging.ILogger<ApnsPushDispatcher>>())
                    : null;
                return new CompositePushDispatcher(fcm, apns);
            });
        }
        else
        {
            services.AddSingleton<IPushDispatcher, NoOpPushDispatcher>();
        }
        services.AddSingleton<IMessageNotifier, SignalRMessageNotifier>();
        services.AddSingleton<EnvelopeNotifyMetrics>();
        services.AddSingleton<ChannelEnvelopeNotifyQueue>();
        services.AddSingleton<IEnvelopeNotifyQueue>(sp => sp.GetRequiredService<ChannelEnvelopeNotifyQueue>());
        services.AddSingleton<IPreKeyBundleRateLimiter, PreKeyBundleRateLimiter>();
        services.AddSingleton<ILoginChallengeRateLimiter>(_ => new LoginChallengeRateLimiter());
        services.AddSingleton<ISessionResetRateLimiter, SessionResetRateLimiter>();
        services.Configure<SignalROptions>(configuration.GetSection(SignalROptions.SectionName));
        var signalROptions = configuration.GetSection(SignalROptions.SectionName).Get<SignalROptions>() ?? new SignalROptions();
        services.AddSingleton<DeviceConnectionRegistry>();
        if (signalROptions.HasRedisBackplane)
        {
            services.AddSingleton<IConnectionMultiplexer>(_ =>
            {
                var configOptions = ConfigurationOptions.Parse(signalROptions.RedisConnectionString!);
                configOptions.AbortOnConnectFail = false;
                return ConnectionMultiplexer.Connect(configOptions);
            });
            services.AddSingleton<RedisDeviceConnectionTerminator>();
            services.AddSingleton<IDeviceConnectionTerminator>(sp => sp.GetRequiredService<RedisDeviceConnectionTerminator>());
            services.AddHostedService(sp => sp.GetRequiredService<RedisDeviceConnectionTerminator>());
        }
        else
        {
            services.AddSingleton<IDeviceConnectionTerminator>(sp => sp.GetRequiredService<DeviceConnectionRegistry>());
        }

        services.AddHostedService<EnvelopePurgeWorker>();
        services.AddHostedService<AttachmentPurgeWorker>();
        services.AddHostedService<HistoryBlobPurgeWorker>();
        services.AddHostedService<EnvelopeNotifyWorker>();

        RegisterAttachmentStorage(services, configuration, isTesting);

        return services;
    }

    private static bool ConnectionStringHasPassword(string connectionString)
    {
        foreach (var part in connectionString.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var idx = part.IndexOf('=');
            if (idx <= 0) continue;
            var key = part[..idx].Trim();
            var value = part[(idx + 1)..].Trim();
            if (key.Equals("Password", StringComparison.OrdinalIgnoreCase)
                || key.Equals("Pwd", StringComparison.OrdinalIgnoreCase))
            {
                return value.Length > 0;
            }
        }

        return false;
    }

    private static void RegisterAttachmentStorage(
        IServiceCollection services,
        IConfiguration configuration,
        bool isTesting)
    {
        var minio = configuration.GetSection(MinioOptions.SectionName).Get<MinioOptions>()
            ?? new MinioOptions();

        if (isTesting)
        {
            services.AddSingleton<IAttachmentStorage, InMemoryAttachmentStorage>();
            return;
        }

        if (string.IsNullOrWhiteSpace(minio.AccessKey) || string.IsNullOrWhiteSpace(minio.SecretKey))
        {
            throw new InvalidOperationException(
                "Minio:AccessKey and Minio:SecretKey are required. Set env Minio__AccessKey / "
                + "Minio__SecretKey (or user-secrets). See server/README.md.");
        }

        services.AddSingleton<IMinioClient>(_ =>
            new MinioClient()
                .WithEndpoint(minio.Endpoint)
                .WithCredentials(minio.AccessKey, minio.SecretKey)
                .WithSSL(minio.UseSsl)
                .WithRegion(minio.Region)
                .Build());
        services.AddSingleton<IAttachmentStorage, MinioAttachmentStorage>();
    }
}
