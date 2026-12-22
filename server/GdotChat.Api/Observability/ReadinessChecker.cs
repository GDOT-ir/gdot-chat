using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Infrastructure.Storage;
using Minio;
using Minio.DataModel.Args;

namespace GdotChat.Api.Observability;

public sealed class ReadinessChecker
{
    private static readonly TimeSpan CheckTimeout = TimeSpan.FromSeconds(3);

    public async Task<(bool IsReady, string PostgresStatus, string MinioStatus)> CheckAsync(
        AppDbContext db,
        IAttachmentStorage attachmentStorage,
        IServiceProvider services,
        IConfiguration configuration,
        IHostEnvironment environment,
        CancellationToken cancellationToken)
    {
        var pgStatus = await CheckPostgresAsync(db, cancellationToken);
        var minioStatus = await CheckMinioAsync(attachmentStorage, services, configuration, environment, cancellationToken);

        var pgReady = pgStatus == "ok";
        var minioReady = minioStatus is "ok" or "skipped";
        return (pgReady && minioReady, pgStatus, minioStatus);
    }

    private static async Task<string> CheckPostgresAsync(AppDbContext db, CancellationToken cancellationToken)
    {
        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            cts.CancelAfter(CheckTimeout);
            var canConnect = await db.Database.CanConnectAsync(cts.Token);
            return canConnect ? "ok" : "unhealthy";
        }
        catch
        {
            return "unhealthy";
        }
    }

    private static async Task<string> CheckMinioAsync(
        IAttachmentStorage attachmentStorage,
        IServiceProvider services,
        IConfiguration configuration,
        IHostEnvironment environment,
        CancellationToken cancellationToken)
    {
        if (environment.IsEnvironment("Testing") || attachmentStorage is InMemoryAttachmentStorage)
            return "skipped";

        var minioClient = services.GetService<IMinioClient>();
        if (minioClient is null)
            return "skipped";

        var minioOptions = configuration.GetSection(MinioOptions.SectionName).Get<MinioOptions>()
            ?? new MinioOptions();
        var bucket = string.IsNullOrWhiteSpace(minioOptions.Bucket) ? "gdot-attachments" : minioOptions.Bucket;

        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            cts.CancelAfter(CheckTimeout);
            await minioClient.BucketExistsAsync(new BucketExistsArgs().WithBucket(bucket), cts.Token);
            return "ok";
        }
        catch
        {
            return "unhealthy";
        }
    }
}
