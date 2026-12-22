using System.Collections.Concurrent;
using System.Globalization;
using System.Text;

namespace GdotChat.Api.Observability;

/// <summary>
/// Privacy-first, zero-PII Prometheus text-exposition metrics collector.
/// Never records user IDs, device IDs, IP addresses, usernames, or route parameters.
/// </summary>
public sealed class GdotMetricsCollector
{
    private sealed class LongBox
    {
        public long Value;
    }

    private static readonly double[] DurationBucketsMs =
    [
        5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000
    ];

    private readonly DateTimeOffset _startedAt = DateTimeOffset.UtcNow;
    private readonly ConcurrentDictionary<(string Method, string StatusClass), LongBox> _httpRequests = new();
    private readonly long[] _durationBucketCounts = new long[DurationBucketsMs.Length + 1];
    private long _durationSumMicroseconds;
    private long _durationTotalCount;

    public void RecordHttpRequest(string method, int statusCode, double durationMs)
    {
        var normalizedMethod = NormalizeMethod(method);
        var statusClass = StatusClassOf(statusCode);
        var box = _httpRequests.GetOrAdd((normalizedMethod, statusClass), static _ => new LongBox());
        Interlocked.Increment(ref box.Value);

        var clampedMs = durationMs < 0 || double.IsNaN(durationMs) || double.IsInfinity(durationMs) ? 0 : durationMs;
        var micros = (long)Math.Round(clampedMs * 1000.0);
        Interlocked.Add(ref _durationSumMicroseconds, micros);
        Interlocked.Increment(ref _durationTotalCount);

        for (var i = 0; i < DurationBucketsMs.Length; i++)
        {
            if (clampedMs <= DurationBucketsMs[i])
                Interlocked.Increment(ref _durationBucketCounts[i]);
        }
        Interlocked.Increment(ref _durationBucketCounts[DurationBucketsMs.Length]);
    }

    public string FormatPrometheus(int activeSignalRConnections)
    {
        var sb = new StringBuilder(2048);
        var inv = CultureInfo.InvariantCulture;

        sb.AppendLine("# HELP gdot_http_requests_total Total HTTP requests handled by method and status class.");
        sb.AppendLine("# TYPE gdot_http_requests_total counter");
        foreach (var kvp in _httpRequests.OrderBy(k => k.Key.Method, StringComparer.Ordinal).ThenBy(k => k.Key.StatusClass, StringComparer.Ordinal))
        {
            var count = Volatile.Read(ref kvp.Value.Value);
            sb.Append("gdot_http_requests_total{method=\"")
              .Append(kvp.Key.Method)
              .Append("\",status_class=\"")
              .Append(kvp.Key.StatusClass)
              .Append("\"} ")
              .AppendLine(count.ToString(inv));
        }

        sb.AppendLine("# HELP gdot_http_request_duration_ms HTTP request duration in milliseconds.");
        sb.AppendLine("# TYPE gdot_http_request_duration_ms histogram");
        for (var i = 0; i < DurationBucketsMs.Length; i++)
        {
            var bucketCount = Volatile.Read(ref _durationBucketCounts[i]);
            sb.Append("gdot_http_request_duration_ms_bucket{le=\"")
              .Append(DurationBucketsMs[i].ToString(inv))
              .Append("\"} ")
              .AppendLine(bucketCount.ToString(inv));
        }
        var infCount = Volatile.Read(ref _durationBucketCounts[DurationBucketsMs.Length]);
        sb.Append("gdot_http_request_duration_ms_bucket{le=\"+Inf\"} ")
          .AppendLine(infCount.ToString(inv));
        var sumMs = Volatile.Read(ref _durationSumMicroseconds) / 1000.0;
        var totalCount = Volatile.Read(ref _durationTotalCount);
        sb.Append("gdot_http_request_duration_ms_sum ")
          .AppendLine(sumMs.ToString("0.###", inv));
        sb.Append("gdot_http_request_duration_ms_count ")
          .AppendLine(totalCount.ToString(inv));

        sb.AppendLine("# HELP gdot_signalr_connections_active Currently active SignalR hub connections.");
        sb.AppendLine("# TYPE gdot_signalr_connections_active gauge");
        sb.Append("gdot_signalr_connections_active ")
          .AppendLine(Math.Max(0, activeSignalRConnections).ToString(inv));

        sb.AppendLine("# HELP gdot_process_working_set_bytes Process working set memory in bytes.");
        sb.AppendLine("# TYPE gdot_process_working_set_bytes gauge");
        sb.Append("gdot_process_working_set_bytes ")
          .AppendLine(Environment.WorkingSet.ToString(inv));

        var uptimeSeconds = Math.Max(0, (DateTimeOffset.UtcNow - _startedAt).TotalSeconds);
        sb.AppendLine("# HELP gdot_process_uptime_seconds Process uptime in seconds.");
        sb.AppendLine("# TYPE gdot_process_uptime_seconds gauge");
        sb.Append("gdot_process_uptime_seconds ")
          .AppendLine(uptimeSeconds.ToString("0.###", inv));

        sb.AppendLine("# HELP gdot_gc_heap_bytes Managed GC heap size in bytes.");
        sb.AppendLine("# TYPE gdot_gc_heap_bytes gauge");
        sb.Append("gdot_gc_heap_bytes ")
          .AppendLine(GC.GetTotalMemory(forceFullCollection: false).ToString(inv));

        return sb.ToString();
    }

    private static string NormalizeMethod(string? method) => method?.ToUpperInvariant() switch
    {
        "GET" => "GET",
        "POST" => "POST",
        "PUT" => "PUT",
        "PATCH" => "PATCH",
        "DELETE" => "DELETE",
        "HEAD" => "HEAD",
        "OPTIONS" => "OPTIONS",
        _ => "OTHER",
    };

    private static string StatusClassOf(int statusCode) => statusCode switch
    {
        >= 200 and < 300 => "2xx",
        >= 300 and < 400 => "3xx",
        >= 400 and < 500 => "4xx",
        >= 500 and < 600 => "5xx",
        _ => "other",
    };
}
