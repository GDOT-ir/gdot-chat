using System.Data;
using System.Data.Common;
using System.Text.RegularExpressions;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Observability;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Persistence;

/// <summary>
/// PERF-14: logs a structured warning and records Prometheus metrics when a database command takes
/// at least <see cref="DatabaseOptions.SlowQueryThresholdMs"/> milliseconds (threshold &lt;= 0 disables).
/// Privacy: only duration, command type, async flag and the (whitespace-collapsed, truncated) SQL
/// text are logged. <see cref="DbCommand.Parameters"/> and their values are never read or logged.
/// </summary>
public sealed partial class SlowQueryInterceptor : DbCommandInterceptor
{
    public const int MaxSqlLength = 512;

    private readonly IOptionsMonitor<DatabaseOptions> _options;
    private readonly ILogger<SlowQueryInterceptor> _logger;
    private readonly DbSlowQueryMetrics _metrics;

    public SlowQueryInterceptor(
        IOptionsMonitor<DatabaseOptions> options,
        ILogger<SlowQueryInterceptor> logger,
        DbSlowQueryMetrics metrics)
    {
        _options = options;
        _logger = logger;
        _metrics = metrics;
    }

    public override DbDataReader ReaderExecuted(DbCommand command, CommandExecutedEventData eventData, DbDataReader result)
    {
        Observe(command, eventData, isAsync: false);
        return result;
    }

    public override ValueTask<DbDataReader> ReaderExecutedAsync(
        DbCommand command, CommandExecutedEventData eventData, DbDataReader result, CancellationToken cancellationToken = default)
    {
        Observe(command, eventData, isAsync: true);
        return new ValueTask<DbDataReader>(result);
    }

    public override int NonQueryExecuted(DbCommand command, CommandExecutedEventData eventData, int result)
    {
        Observe(command, eventData, isAsync: false);
        return result;
    }

    public override ValueTask<int> NonQueryExecutedAsync(
        DbCommand command, CommandExecutedEventData eventData, int result, CancellationToken cancellationToken = default)
    {
        Observe(command, eventData, isAsync: true);
        return new ValueTask<int>(result);
    }

    public override object? ScalarExecuted(DbCommand command, CommandExecutedEventData eventData, object? result)
    {
        Observe(command, eventData, isAsync: false);
        return result;
    }

    public override ValueTask<object?> ScalarExecutedAsync(
        DbCommand command, CommandExecutedEventData eventData, object? result, CancellationToken cancellationToken = default)
    {
        Observe(command, eventData, isAsync: true);
        return new ValueTask<object?>(result);
    }

    private void Observe(DbCommand command, CommandExecutedEventData eventData, bool isAsync)
    {
        var thresholdMs = _options.CurrentValue.SlowQueryThresholdMs;
        if (thresholdMs <= 0) return;

        var durationMs = eventData.Duration.TotalMilliseconds;
        if (durationMs < thresholdMs) return;

        var sql = NormalizeSql(command.CommandText);
        _metrics.RecordSlowQuery(durationMs);
        _logger.LogWarning(
            "Slow database query: {DurationMs} ms (threshold {ThresholdMs} ms), command type {CommandType}, async {IsAsync}, sql {Sql}",
            Math.Round(durationMs, 1),
            thresholdMs,
            CommandTypeName(command.CommandType),
            isAsync,
            sql);
    }

    private static string CommandTypeName(CommandType type) => type switch
    {
        CommandType.Text => "Text",
        CommandType.StoredProcedure => "StoredProcedure",
        CommandType.TableDirect => "TableDirect",
        _ => "Other",
    };

    /// <summary>Collapses whitespace and truncates SQL text to <see cref="MaxSqlLength"/> characters.</summary>
    public static string NormalizeSql(string? sql)
    {
        if (string.IsNullOrWhiteSpace(sql)) return string.Empty;
        var collapsed = WhitespaceRegex().Replace(sql, " ").Trim();
        return collapsed.Length <= MaxSqlLength ? collapsed : collapsed[..MaxSqlLength] + "…";
    }

    [GeneratedRegex(@"\s+")]
    private static partial Regex WhitespaceRegex();
}
