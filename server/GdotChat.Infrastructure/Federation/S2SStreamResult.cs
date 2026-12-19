using System.Net.Http;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// Thrown by <see cref="BoundedReadStream"/> when a streamed S2S attachment response
/// exceeds the configured maximum byte limit mid-stream (for example on chunked transfers
/// without a declared Content-Length header).
/// </summary>
public sealed class S2SPayloadTooLargeException : Exception
{
    public long MaxBytes { get; }

    public S2SPayloadTooLargeException(long maxBytes, string? message = null)
        : base(message ?? $"Attachment exceeds max proxy limit ({maxBytes} bytes).")
    {
        MaxBytes = maxBytes;
    }
}

/// <summary>
/// Read-only stream wrapper that enforces an exact upper bound on total bytes read from
/// an upstream S2S response stream without buffering the payload in memory.
/// Throws <see cref="S2SPayloadTooLargeException"/> immediately if the upstream yields
/// even one byte past <see cref="MaxBytes"/>.
/// </summary>
public sealed class BoundedReadStream : Stream
{
    private readonly Stream _inner;
    private readonly long _maxBytes;
    private long _totalRead;
    private bool _disposed;

    public BoundedReadStream(Stream inner, long maxBytes)
    {
        _inner = inner ?? throw new ArgumentNullException(nameof(inner));
        if (maxBytes < 0)
            throw new ArgumentOutOfRangeException(nameof(maxBytes), "maxBytes must be non-negative.");
        _maxBytes = maxBytes;
    }

    public long MaxBytes => _maxBytes;
    public long TotalRead => _totalRead;

    public override bool CanRead => !_disposed && _inner.CanRead;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position
    {
        get => throw new NotSupportedException();
        set => throw new NotSupportedException();
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        ValidateBufferArguments(buffer, offset, count);
        return Read(buffer.AsSpan(offset, count));
    }

    public override int Read(Span<byte> buffer)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (buffer.Length == 0)
            return 0;

        var toRead = ComputeReadCount(buffer.Length);
        var read = _inner.Read(buffer[..toRead]);
        return AccountBytes(read);
    }

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        ValidateBufferArguments(buffer, offset, count);
        return ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (buffer.Length == 0)
            return 0;

        var toRead = ComputeReadCount(buffer.Length);
        var read = await _inner.ReadAsync(buffer[..toRead], cancellationToken).ConfigureAwait(false);
        return AccountBytes(read);
    }

    private int ComputeReadCount(int requested)
    {
        var remaining = _maxBytes - _totalRead;
        // Read up to remaining + 1 bytes so any overflow byte is detected immediately
        // without ever returning bytes past _maxBytes to the caller.
        var maxChunk = remaining >= int.MaxValue ? int.MaxValue : (int)(remaining + 1);
        return Math.Min(requested, maxChunk);
    }

    private int AccountBytes(int read)
    {
        if (read <= 0)
            return 0;

        _totalRead += read;
        if (_totalRead > _maxBytes)
            throw new S2SPayloadTooLargeException(_maxBytes);

        return read;
    }

    public override void Flush() => throw new NotSupportedException();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    protected override void Dispose(bool disposing)
    {
        if (!_disposed)
        {
            _disposed = true;
            if (disposing)
                _inner.Dispose();
        }
        base.Dispose(disposing);
    }

    public override async ValueTask DisposeAsync()
    {
        if (!_disposed)
        {
            _disposed = true;
            await _inner.DisposeAsync().ConfigureAwait(false);
        }
        await base.DisposeAsync().ConfigureAwait(false);
    }
}

/// <summary>
/// Streaming result of an outbound signed S2S binary GET request.
/// Owns the underlying <see cref="HttpResponseMessage"/> and bounded <see cref="Body"/> stream;
/// callers MUST dispose it (via <c>await using</c>) once streaming completes or aborts.
/// </summary>
public sealed class S2SStreamResult : IAsyncDisposable, IDisposable
{
    private readonly HttpResponseMessage? _response;
    private int _disposed;

    public bool IsSuccess { get; }
    public int StatusCode { get; }
    public Stream? Body { get; }
    public long? ContentLength { get; }
    public string? ContentType { get; }
    public IReadOnlyDictionary<string, string>? Headers { get; }
    public string? ErrorMessage { get; }

    private S2SStreamResult(
        bool isSuccess,
        int statusCode,
        Stream? body,
        long? contentLength,
        string? contentType,
        IReadOnlyDictionary<string, string>? headers,
        string? errorMessage,
        HttpResponseMessage? response)
    {
        IsSuccess = isSuccess;
        StatusCode = statusCode;
        Body = body;
        ContentLength = contentLength;
        ContentType = contentType;
        Headers = headers;
        ErrorMessage = errorMessage;
        _response = response;
    }

    public static S2SStreamResult Success(
        int statusCode,
        Stream body,
        long? contentLength = null,
        string? contentType = null,
        IReadOnlyDictionary<string, string>? headers = null,
        HttpResponseMessage? response = null)
        => new(true, statusCode, body, contentLength, contentType, headers, null, response);

    public static S2SStreamResult Failure(int statusCode, string? errorMessage = null)
        => new(false, statusCode, null, null, null, null, errorMessage, null);

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        Body?.Dispose();
        _response?.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        if (Body is not null)
            await Body.DisposeAsync().ConfigureAwait(false);

        _response?.Dispose();
    }
}
