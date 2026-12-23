using System.Collections.Concurrent;
using System.Text.Json;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Observability;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Npgsql;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-14 (Option 2): typed Npgsql pool/timeout defaults, the privacy-safe slow-query interceptor
/// (real PostgreSQL via the shared Testcontainers database), and the hardened production deploy
/// configuration (PostgreSQL 18 tuning, pg_stat_statements, least-privilege postgres_exporter).
/// Every test builds its own options, metrics, logger and SQL, so it never depends on other tests' data.
/// </summary>
[Collection("Integration")]
public sealed class DatabaseTuningAndSlowQueryPerf14Tests
{
    private const string Sentinel = "SECRET_PII_DO_NOT_LOG_99182";
    private readonly GdotChatWebApplicationFactory _factory;

    public DatabaseTuningAndSlowQueryPerf14Tests(GdotChatWebApplicationFactory factory)
    {
        _factory = factory;
    }

    // ---------------------------------------------------------------- helpers

    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public ConcurrentQueue<(LogLevel Level, string Message)> Entries { get; } = new();

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            var message = formatter(state, exception);
            if (state is IEnumerable<KeyValuePair<string, object?>> kvps)
            {
                // Include structured values too, so a leaked parameter would be caught even if the
                // rendered template hid it.
                message += " | " + string.Join(";", kvps.Select(k => $"{k.Key}={k.Value}"));
            }
            if (exception is not null) message += " | " + exception;
            Entries.Enqueue((logLevel, message));
        }

        public List<string> Warnings => Entries.Where(e => e.Level >= LogLevel.Warning).Select(e => e.Message).ToList();
    }

    private sealed class StaticOptionsMonitor<T> : IOptionsMonitor<T>
    {
        public StaticOptionsMonitor(T value) => CurrentValue = value;
        public T CurrentValue { get; }
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    private async Task<string> ConnectionStringAsync()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var existing = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        return existing.Database.GetConnectionString()
            ?? existing.Database.GetDbConnection().ConnectionString
            ?? throw new InvalidOperationException("missing connection string");
    }

    private sealed record Harness(AppDbContext Db, CapturingLogger<SlowQueryInterceptor> Logger, DbSlowQueryMetrics Metrics) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync() => await Db.DisposeAsync();
    }

    private async Task<Harness> NewHarnessAsync(int thresholdMs)
    {
        var cs = await ConnectionStringAsync();
        var logger = new CapturingLogger<SlowQueryInterceptor>();
        var metrics = new DbSlowQueryMetrics();
        var interceptor = new SlowQueryInterceptor(
            new StaticOptionsMonitor<DatabaseOptions>(new DatabaseOptions { SlowQueryThresholdMs = thresholdMs }),
            logger,
            metrics);
        var builder = new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(cs).AddInterceptors(interceptor);
        return new Harness(new AppDbContext(builder.Options), logger, metrics);
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "server", "GdotChat.Api", "appsettings.json")))
                return dir.FullName;
            if (File.Exists(Path.Combine(dir.FullName, "GdotChat.Api", "appsettings.json")))
                return dir.Parent!.FullName;
            dir = dir.Parent;
        }
        throw new InvalidOperationException("Could not locate repo root from " + AppContext.BaseDirectory);
    }

    private static string ReadRepoFile(string relative) =>
        File.ReadAllText(Path.Combine(FindRepoRoot(), relative));

    /// <summary>Returns the YAML block of a top-level compose service (two-space indented key).</summary>
    private static string ComposeServiceBlock(string compose, string service)
    {
        var lines = compose.Replace("\r\n", "\n").Split('\n');
        var start = Array.FindIndex(lines, l => l == $"  {service}:");
        Assert.True(start >= 0, $"service {service} not found");
        var end = start + 1;
        while (end < lines.Length)
        {
            var l = lines[end];
            if (l.Length > 0 && !char.IsWhiteSpace(l[0])) break;
            if (l.StartsWith("  ", StringComparison.Ordinal) && l.Length > 2 && l[2] != ' ' && l[2] != '#' && l.TrimEnd().EndsWith(':')) break;
            end++;
        }
        return string.Join('\n', lines[start..end]);
    }

    private static List<string> NonCommentLines(string block) =>
        block.Split('\n').Where(l => !l.TrimStart().StartsWith('#')).ToList();

    // ------------------------------------------------ connection string helper

    [Fact]
    public void ApplyDefaults_SetsPoolAndTimeoutDefaults_WhenOmitted()
    {
        var result = NpgsqlConnectionStringHelper.ApplyDefaults(
            "Host=db;Port=5432;Database=gdotchat;Username=gdot;Password=x", new DatabaseOptions());
        var b = new NpgsqlConnectionStringBuilder(result);

        Assert.Equal(50, b.MaxPoolSize);
        Assert.Equal(2, b.MinPoolSize);
        Assert.Equal(15, b.Timeout);
        Assert.Equal(300, b.ConnectionIdleLifetime);
        Assert.Equal("db", b.Host);
        Assert.Equal("gdotchat", b.Database);
        Assert.Equal("x", b.Password);
    }

    [Fact]
    public void ApplyDefaults_UsesBuiltInDefaults_WhenOptionsNull()
    {
        var b = new NpgsqlConnectionStringBuilder(NpgsqlConnectionStringHelper.ApplyDefaults("Host=db;Database=d", null));
        Assert.Equal(DatabaseOptions.DefaultMaxPoolSize, b.MaxPoolSize);
        Assert.Equal(DatabaseOptions.DefaultMinPoolSize, b.MinPoolSize);
        Assert.Equal(DatabaseOptions.DefaultConnectionTimeoutSeconds, b.Timeout);
        Assert.Equal(DatabaseOptions.DefaultConnectionIdleLifetimeSeconds, b.ConnectionIdleLifetime);
    }

    [Fact]
    public void ApplyDefaults_AppliesCustomOptionValues()
    {
        var opts = new DatabaseOptions
        {
            MaxPoolSize = 20, MinPoolSize = 1, ConnectionTimeoutSeconds = 7, ConnectionIdleLifetimeSeconds = 60,
        };
        var b = new NpgsqlConnectionStringBuilder(NpgsqlConnectionStringHelper.ApplyDefaults("Host=db;Database=d", opts));
        Assert.Equal(20, b.MaxPoolSize);
        Assert.Equal(1, b.MinPoolSize);
        Assert.Equal(7, b.Timeout);
        Assert.Equal(60, b.ConnectionIdleLifetime);
    }

    [Theory]
    [InlineData("Host=db;Database=d;MaxPoolSize=7;MinPoolSize=1;Timeout=9;Connection Idle Lifetime=42")]
    [InlineData("Host=db;Database=d;Maximum Pool Size=7;Minimum Pool Size=1;Timeout=9;ConnectionIdleLifetime=42")]
    [InlineData("host=db;database=d;maximum pool size=7;minimum pool size=1;timeout=9;connection idle lifetime=42")]
    public void ApplyDefaults_PreservesExplicitConnectionStringOverrides(string cs)
    {
        var b = new NpgsqlConnectionStringBuilder(NpgsqlConnectionStringHelper.ApplyDefaults(cs, new DatabaseOptions()));
        Assert.Equal(7, b.MaxPoolSize);
        Assert.Equal(1, b.MinPoolSize);
        Assert.Equal(9, b.Timeout);
        Assert.Equal(42, b.ConnectionIdleLifetime);
    }

    [Fact]
    public void ApplyDefaults_PreservesOnlyTheExplicitKeys_AndDefaultsTheRest()
    {
        var b = new NpgsqlConnectionStringBuilder(
            NpgsqlConnectionStringHelper.ApplyDefaults("Host=db;Database=d;MaxPoolSize=80", new DatabaseOptions()));
        Assert.Equal(80, b.MaxPoolSize);
        Assert.Equal(2, b.MinPoolSize);
        Assert.Equal(15, b.Timeout);
    }

    [Fact]
    public void ApplyDefaults_TestingMode_UsesMinPoolSizeZero_UnlessExplicit()
    {
        var b = new NpgsqlConnectionStringBuilder(
            NpgsqlConnectionStringHelper.ApplyDefaults("Host=db;Database=d", new DatabaseOptions(), isTesting: true));
        Assert.Equal(0, b.MinPoolSize);
        Assert.Equal(50, b.MaxPoolSize);

        var explicitMin = new NpgsqlConnectionStringBuilder(
            NpgsqlConnectionStringHelper.ApplyDefaults("Host=db;Database=d;MinPoolSize=3", new DatabaseOptions(), isTesting: true));
        Assert.Equal(3, explicitMin.MinPoolSize);
    }

    [Fact]
    public void ApplyDefaults_ClampsMinPoolSizeToMaxPoolSize()
    {
        var opts = new DatabaseOptions { MaxPoolSize = 4, MinPoolSize = 10 };
        var b = new NpgsqlConnectionStringBuilder(NpgsqlConnectionStringHelper.ApplyDefaults("Host=db;Database=d", opts));
        Assert.Equal(4, b.MaxPoolSize);
        Assert.True(b.MinPoolSize <= 4);
    }

    [Fact]
    public void DatabaseOptions_InvalidValuesFallBackToSafeDefaults()
    {
        var opts = new DatabaseOptions
        {
            MaxPoolSize = 0, MinPoolSize = -5, ConnectionTimeoutSeconds = -1,
            ConnectionIdleLifetimeSeconds = 0, CommandTimeoutSeconds = 0,
        };
        Assert.Equal(50, opts.GetNormalizedMaxPoolSize());
        Assert.Equal(0, opts.GetNormalizedMinPoolSize());
        Assert.Equal(15, opts.GetNormalizedConnectionTimeoutSeconds());
        Assert.Equal(300, opts.GetNormalizedConnectionIdleLifetimeSeconds());
        Assert.Equal(30, opts.GetNormalizedCommandTimeoutSeconds());
        Assert.Equal(250, new DatabaseOptions().SlowQueryThresholdMs);
    }

    [Fact]
    public void Appsettings_ContainsDatabaseSectionWithDefaults()
    {
        using var doc = JsonDocument.Parse(ReadRepoFile("server/GdotChat.Api/appsettings.json"));
        var db = doc.RootElement.GetProperty("Database");
        Assert.Equal(50, db.GetProperty("MaxPoolSize").GetInt32());
        Assert.Equal(2, db.GetProperty("MinPoolSize").GetInt32());
        Assert.Equal(15, db.GetProperty("ConnectionTimeoutSeconds").GetInt32());
        Assert.Equal(300, db.GetProperty("ConnectionIdleLifetimeSeconds").GetInt32());
        Assert.Equal(30, db.GetProperty("CommandTimeoutSeconds").GetInt32());
        Assert.Equal(250, db.GetProperty("SlowQueryThresholdMs").GetInt32());
    }

    [Fact]
    public void ProductionDi_RegistersInterceptorAndAppliesPoolDefaults()
    {
        var di = ReadRepoFile("server/GdotChat.Infrastructure/DependencyInjection.cs");
        Assert.Contains("NpgsqlConnectionStringHelper.ApplyDefaults(", di);
        Assert.Contains("AddInterceptors(sp.GetRequiredService<SlowQueryInterceptor>())", di);
        Assert.Contains("CommandTimeout(databaseOptions.GetNormalizedCommandTimeoutSeconds())", di);
        Assert.Contains("Configure<DatabaseOptions>", di);
    }

    // ---------------------------------------------------- slow query interceptor

    [Fact]
    public async Task SlowQuery_FastQuery_DoesNotWarnOrCount()
    {
        await using var h = await NewHarnessAsync(thresholdMs: 10_000);
        var value = await h.Db.Database.SqlQueryRaw<int>("SELECT 1 AS \"Value\"").SingleAsync();
        Assert.Equal(1, value);
        await h.Db.Database.ExecuteSqlRawAsync("SELECT pg_sleep(0)");

        Assert.Empty(h.Logger.Warnings);
        Assert.Equal(0, h.Metrics.SlowQueryCount);
    }

    [Fact]
    public async Task SlowQuery_SlowReaderQuery_WarnsAndCounts_WithoutLeakingParameterValues()
    {
        await using var h = await NewHarnessAsync(thresholdMs: 10);
        var rows = await h.Db.Database
            .SqlQueryRaw<string>("SELECT pg_sleep(0.15)::text || {0} AS \"Value\"", Sentinel)
            .ToListAsync();
        Assert.Single(rows);

        var warnings = h.Logger.Warnings;
        Assert.NotEmpty(warnings);
        Assert.Contains(warnings, w => w.Contains("Slow database query", StringComparison.Ordinal));
        Assert.Contains(warnings, w => w.Contains("pg_sleep", StringComparison.Ordinal));
        Assert.Contains(warnings, w => w.Contains("IsAsync=True", StringComparison.Ordinal));
        Assert.All(h.Logger.Entries, e => Assert.DoesNotContain(Sentinel, e.Message, StringComparison.Ordinal));
        Assert.True(h.Metrics.SlowQueryCount >= 1);

        var text = h.Metrics.FormatPrometheus();
        Assert.Contains("# TYPE gdot_db_slow_queries_total counter", text);
        Assert.Contains($"gdot_db_slow_queries_total {h.Metrics.SlowQueryCount}", text);
        Assert.Contains("gdot_db_slow_query_duration_ms_bucket{le=\"+Inf\"}", text);
        Assert.DoesNotContain(Sentinel, text, StringComparison.Ordinal);
        Assert.DoesNotContain("pg_sleep", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SlowQuery_SlowNonQuery_WarnsAndCounts()
    {
        await using var h = await NewHarnessAsync(thresholdMs: 10);
        var before = h.Metrics.SlowQueryCount;
        await h.Db.Database.ExecuteSqlRawAsync("SELECT pg_sleep(0.15)");

        Assert.True(h.Metrics.SlowQueryCount > before);
        Assert.Contains(h.Logger.Warnings, w => w.Contains("pg_sleep", StringComparison.Ordinal));
    }

    [Fact]
    public async Task SlowQuery_ScalarAndSyncPaths_WarnAndCount_WithoutLeakingParameterValues()
    {
        await using var h = await NewHarnessAsync(thresholdMs: 10);
        var logger = h.Logger;
        var interceptor = new SlowQueryInterceptor(
            new StaticOptionsMonitor<DatabaseOptions>(new DatabaseOptions { SlowQueryThresholdMs = 10 }),
            logger,
            h.Metrics);

        await using var conn = new NpgsqlConnection(await ConnectionStringAsync());
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT  @secret\n   FROM  pg_sleep(0)";
        cmd.Parameters.Add(new NpgsqlParameter("secret", Sentinel));

        var executed = Perf14EventData.Executed(cmd, TimeSpan.FromMilliseconds(400), async: false);
        interceptor.ScalarExecuted(cmd, executed, "scalar-result");
        interceptor.ReaderExecuted(cmd, executed, null!);
        interceptor.NonQueryExecuted(cmd, executed, 1);
        Assert.Equal(3, h.Metrics.SlowQueryCount);

        var executedAsync = Perf14EventData.Executed(cmd, TimeSpan.FromMilliseconds(400), async: true);
        await interceptor.ScalarExecutedAsync(cmd, executedAsync, "scalar-result");
        await interceptor.ReaderExecutedAsync(cmd, executedAsync, null!);
        await interceptor.NonQueryExecutedAsync(cmd, executedAsync, 1);
        Assert.Equal(6, h.Metrics.SlowQueryCount);

        // Under the threshold: nothing new is recorded.
        var fast = Perf14EventData.Executed(cmd, TimeSpan.FromMilliseconds(2), async: true);
        await interceptor.ScalarExecutedAsync(cmd, fast, null);
        Assert.Equal(6, h.Metrics.SlowQueryCount);

        var warnings = logger.Warnings;
        Assert.Equal(6, warnings.Count);
        Assert.Equal(3, warnings.Count(w => w.Contains("IsAsync=True", StringComparison.Ordinal)));
        Assert.Equal(3, warnings.Count(w => w.Contains("IsAsync=False", StringComparison.Ordinal)));
        Assert.All(warnings, w => Assert.Contains("SELECT @secret FROM pg_sleep(0)", w, StringComparison.Ordinal));
        Assert.All(logger.Entries, e => Assert.DoesNotContain(Sentinel, e.Message, StringComparison.Ordinal));

        // Disabled threshold ignores even very slow commands.
        var disabled = new SlowQueryInterceptor(
            new StaticOptionsMonitor<DatabaseOptions>(new DatabaseOptions { SlowQueryThresholdMs = 0 }),
            logger,
            h.Metrics);
        disabled.ScalarExecuted(cmd, Perf14EventData.Executed(cmd, TimeSpan.FromSeconds(30), async: false), null);
        Assert.Equal(6, h.Metrics.SlowQueryCount);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    public async Task SlowQuery_NonPositiveThreshold_DisablesLoggingAndMetrics(int threshold)
    {
        await using var h = await NewHarnessAsync(threshold);
        await h.Db.Database.ExecuteSqlRawAsync("SELECT pg_sleep(0.1)");
        await h.Db.Database.SqlQueryRaw<int>("SELECT 1 AS \"Value\"").SingleAsync();

        Assert.Empty(h.Logger.Warnings);
        Assert.Equal(0, h.Metrics.SlowQueryCount);
    }

    [Fact]
    public void NormalizeSql_CollapsesWhitespace_AndTruncates()
    {
        Assert.Equal("SELECT 1 FROM t", SlowQueryInterceptor.NormalizeSql("SELECT  1\n\tFROM   t\n"));
        Assert.Equal(string.Empty, SlowQueryInterceptor.NormalizeSql(null));
        var longSql = "SELECT " + new string('a', 2000);
        var normalized = SlowQueryInterceptor.NormalizeSql(longSql);
        Assert.True(normalized.Length <= SlowQueryInterceptor.MaxSqlLength + 1);
        Assert.EndsWith("…", normalized);
    }

    [Fact]
    public async Task MetricsEndpoint_ExposesSlowQueryMetrics()
    {
        var client = _factory.CreateClient();
        var res = await client.GetAsync("/metrics");
        if (res.StatusCode == System.Net.HttpStatusCode.Forbidden) return; // guarded outside Testing
        res.EnsureSuccessStatusCode();
        var body = await res.Content.ReadAsStringAsync();
        Assert.Contains("gdot_http_requests_total", body);
        Assert.Contains("# TYPE gdot_db_slow_queries_total counter", body);
        Assert.Contains("# TYPE gdot_db_slow_query_duration_ms histogram", body);
    }

    // ------------------------------------------------ production deploy config

    [Fact]
    public void ProdCompose_Postgres18_HasTuningFlagsAndBoundedStatStatements()
    {
        var compose = ReadRepoFile("deploy/docker-compose.prod.yml");
        var pg = ComposeServiceBlock(compose, "postgres");
        Assert.Contains("image: postgres:18-alpine", pg);
        foreach (var flag in new[]
        {
            "shared_buffers=256MB", "effective_cache_size=640MB", "work_mem=8MB", "maintenance_work_mem=64MB",
            "max_connections=100", "wal_compression=lz4", "random_page_cost=1.1", "effective_io_concurrency=200",
            "checkpoint_completion_target=0.9", "log_min_duration_statement=250", "log_parameter_max_length=0",
            "autovacuum_vacuum_scale_factor=0.05", "autovacuum_analyze_scale_factor=0.02",
            "shared_preload_libraries=pg_stat_statements", "pg_stat_statements.max=5000", "pg_stat_statements.track=top",
        })
        {
            Assert.Contains("- " + flag, pg);
        }
        Assert.Contains("./postgres/init-monitoring.sh:/docker-entrypoint-initdb.d/", pg);
        Assert.Contains(":ro", pg.Split('\n').Single(l => l.Contains("init-monitoring.sh")));
        Assert.DoesNotContain("ports:", pg);
    }

    [Fact]
    public void ProdCompose_PostgresExporter_IsHardenedInternalAndLeastPrivilege()
    {
        var compose = ReadRepoFile("deploy/docker-compose.prod.yml");
        var ex = ComposeServiceBlock(compose, "postgres_exporter");
        var lines = NonCommentLines(ex);
        var body = string.Join('\n', lines);

        Assert.Matches(@"image: quay\.io/prometheuscommunity/postgres-exporter:v\d+\.\d+\.\d+", body);
        Assert.Contains("profiles: [\"observability\"]", body);
        Assert.Contains("read_only: true", body);
        Assert.Contains("no-new-privileges:true", body);
        Assert.Contains("cap_drop:", body);
        Assert.Contains("- ALL", body);
        Assert.Contains("user: \"65534:65534\"", body);
        Assert.Contains("/tmp:size=16M,noexec,nosuid", body);
        Assert.Contains("cpus: \"0.25\"", body);
        Assert.Contains("memory: 64M", body);
        Assert.DoesNotContain(lines, l => l.Trim() == "ports:");
        Assert.DoesNotContain("network_mode: host", body);
        Assert.Contains("- gdot-internal", body);
        Assert.Contains("condition: service_healthy", body);

        Assert.Contains("DATA_SOURCE_URI: \"postgres:5432/${POSTGRES_DB:-gdotchat}?sslmode=disable\"", body);
        Assert.Contains("DATA_SOURCE_USER: \"${POSTGRES_EXPORTER_USER:-gdot_exporter}\"", body);
        Assert.Contains("DATA_SOURCE_PASS: \"${POSTGRES_EXPORTER_PASSWORD:?set POSTGRES_EXPORTER_PASSWORD in deploy/.env.prod}\"", body);
        Assert.DoesNotContain("POSTGRES_PASSWORD", body);
        Assert.DoesNotContain("DATA_SOURCE_NAME", body);
        Assert.DoesNotContain("include_query", body);
    }

    [Fact]
    public void Prometheus_ScrapesPostgresExporter()
    {
        var prom = ReadRepoFile("deploy/observability/prometheus.yml");
        Assert.Contains("job_name: \"gdot-postgres\"", prom);
        Assert.Contains("postgres_exporter:9187", prom);
        Assert.Contains("api:8080", prom);
    }

    [Fact]
    public void InitScript_EnablesExtension_AndCreatesLeastPrivilegeMonitorRole()
    {
        var path = Path.Combine(FindRepoRoot(), "deploy/postgres/init-monitoring.sh");
        Assert.True(File.Exists(path));
        var script = File.ReadAllText(path);
        Assert.StartsWith("#!/bin/sh", script);
        Assert.Contains("set -eu", script);
        Assert.Contains("CREATE EXTENSION IF NOT EXISTS pg_stat_statements;", script);
        Assert.Contains("GRANT pg_monitor TO %I", script);
        Assert.Contains("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I", script);
        Assert.Contains("REVOKE CREATE ON SCHEMA public FROM %I", script);
        Assert.Contains("NOSUPERUSER", script);
        Assert.Contains("\\getenv exporter_password POSTGRES_EXPORTER_PASSWORD", script);
        Assert.Contains("existing volume", script, StringComparison.OrdinalIgnoreCase);

        // The password must never be interpolated into a psql command-line argument.
        foreach (var line in NonCommentLines(script).Where(l => l.Contains("psql")))
        {
            Assert.DoesNotContain("POSTGRES_EXPORTER_PASSWORD", line);
            Assert.DoesNotContain("-v exporter_password", line);
        }
        Assert.DoesNotContain("GRANT ALL", script);
        Assert.DoesNotContain("SUPERUSER PASSWORD", script);

        if (!OperatingSystem.IsWindows())
        {
            Assert.True(File.GetUnixFileMode(path).HasFlag(UnixFileMode.UserExecute),
                "init-monitoring.sh must be executable so the postgres entrypoint runs it");
        }
    }

    [Fact]
    public void EnvProdExample_DocumentsExporterCredentials()
    {
        var example = ReadRepoFile("deploy/.env.prod.example");
        Assert.Contains("POSTGRES_EXPORTER_USER=gdot_exporter", example);
        Assert.Matches(@"(?m)^POSTGRES_EXPORTER_PASSWORD=CHANGE_ME", example);
    }
}

internal static class Perf14EventData
{
    /// <summary>Builds a CommandExecutedEventData with a chosen duration for direct interceptor tests.</summary>
    public static Microsoft.EntityFrameworkCore.Diagnostics.CommandExecutedEventData Executed(
        System.Data.Common.DbCommand command, TimeSpan duration, bool async)
    {
        return new Microsoft.EntityFrameworkCore.Diagnostics.CommandExecutedEventData(
            eventDefinition: null!,
            messageGenerator: (_, _) => string.Empty,
            connection: command.Connection!,
            command: command,
            logCommandText: command.CommandText,
            context: null,
            executeMethod: Microsoft.EntityFrameworkCore.Diagnostics.DbCommandMethod.ExecuteScalar,
            commandId: Guid.NewGuid(),
            connectionId: Guid.NewGuid(),
            result: null,
            logParameterValues: false,
            startTime: DateTimeOffset.UtcNow - duration,
            duration: duration,
            commandSource: Microsoft.EntityFrameworkCore.Diagnostics.CommandSource.Unknown,
            async: async);
    }
}
