using System.Globalization;
using System.Text;

namespace GdotChat.Infrastructure.Observability;

/// <summary>
/// PERF-14: privacy-first slow-query metrics (counts and durations only; never SQL text,
/// parameter values, user IDs or device IDs). Rendered in Prometheus text format by the API's
/// /metrics endpoint, following the same hand-written exposition pattern as GdotMetricsCollector.
/// </summary>
public sealed class DbSlowQueryMetrics
{
    private static readonly double[] DurationBucketsMs =
    [
        50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000
    ];

    private readonly long[] _bucketCounts = new long[DurationBucketsMs.Length + 1];
    private long _sumMicroseconds;
    private long _total;

    public long SlowQueryCount => Volatile.Read(ref _total);

    public void RecordSlowQuery(double durationMs)
    {
        var clampedMs = durationMs < 0 || double.IsNaN(durationMs) || double.IsInfinity(durationMs) ? 0 : durationMs;
        Interlocked.Add(ref _sumMicroseconds, (long)Math.Round(clampedMs * 1000.0));
        Interlocked.Increment(ref _total);

        for (var i = 0; i < DurationBucketsMs.Length; i++)
        {
            if (clampedMs <= DurationBucketsMs[i])
                Interlocked.Increment(ref _bucketCounts[i]);
        }
        Interlocked.Increment(ref _bucketCounts[DurationBucketsMs.Length]);
    }

    public string FormatPrometheus()
    {
        var sb = new StringBuilder(1024);
        AppendPrometheus(sb);
        return sb.ToString();
    }

    public void AppendPrometheus(StringBuilder sb)
    {
        var inv = CultureInfo.InvariantCulture;
        var total = Volatile.Read(ref _total);

        sb.AppendLine("# HELP gdot_db_slow_queries_total Database commands whose duration reached the configured slow-query threshold.");
        sb.AppendLine("# TYPE gdot_db_slow_queries_total counter");
        sb.Append("gdot_db_slow_queries_total ").AppendLine(total.ToString(inv));

        sb.AppendLine("# HELP gdot_db_slow_query_duration_ms Duration of slow database commands in milliseconds.");
        sb.AppendLine("# TYPE gdot_db_slow_query_duration_ms histogram");
        for (var i = 0; i < DurationBucketsMs.Length; i++)
        {
            sb.Append("gdot_db_slow_query_duration_ms_bucket{le=\"")
              .Append(DurationBucketsMs[i].ToString(inv))
              .Append("\"} ")
              .AppendLine(Volatile.Read(ref _bucketCounts[i]).ToString(inv));
        }
        sb.Append("gdot_db_slow_query_duration_ms_bucket{le=\"+Inf\"} ")
          .AppendLine(Volatile.Read(ref _bucketCounts[DurationBucketsMs.Length]).ToString(inv));
        sb.Append("gdot_db_slow_query_duration_ms_sum ")
          .AppendLine((Volatile.Read(ref _sumMicroseconds) / 1000.0).ToString("0.###", inv));
        sb.Append("gdot_db_slow_query_duration_ms_count ").AppendLine(total.ToString(inv));
    }
}
