using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;

namespace GdotChat.Api.Security;

/// <summary>
/// Enforces a hard request-body byte limit in hosts without Kestrel's body-size feature
/// (such as TestServer) alongside <see cref="RequestSizeLimitAttribute"/> in production.
/// Runs with <see cref="Order"/> = 1 so auth resource filters such as <see cref="S2SAuthFilter"/>
/// reject unauthenticated traffic before any body bytes are read.
/// </summary>
[AttributeUsage(AttributeTargets.Method)]
public sealed class EnforceBodySizeLimitAttribute : Attribute, IAsyncResourceFilter, IOrderedFilter
{
    public long MaxBytes { get; }

    public int Order { get; set; } = 1;

    public EnforceBodySizeLimitAttribute(long maxBytes) => MaxBytes = maxBytes;

    public async Task OnResourceExecutionAsync(ResourceExecutingContext context, ResourceExecutionDelegate next)
    {
        var request = context.HttpContext.Request;
        if (request.ContentLength is long cl && cl > MaxBytes)
        {
            // SEC-39: never set an error result after the response has already started.
            if (context.HttpContext.Response.HasStarted)
            {
                context.HttpContext.Abort();
                return;
            }
            context.Result = TooLarge(MaxBytes);
            return;
        }

        var original = request.Body;
        request.Body = new BoundedReadStream(original, MaxBytes);
        try
        {
            await next();
        }
        catch (BadHttpRequestException ex)
            when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge && !context.HttpContext.Response.HasStarted)
        {
            context.Result = TooLarge(MaxBytes);
        }
        finally
        {
            request.Body = original;
        }
    }

    private static ObjectResult TooLarge(long maxBytes) =>
        new(new { error = "Request body exceeds the maximum allowed size", maxBytes })
        {
            StatusCode = StatusCodes.Status413PayloadTooLarge,
        };

    internal sealed class BoundedReadStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _maxBytes;
        private long _read;

        public BoundedReadStream(Stream inner, long maxBytes)
        {
            _inner = inner;
            _maxBytes = maxBytes;
        }

        public override bool CanRead => _inner.CanRead;
        public override bool CanSeek => _inner.CanSeek;
        public override bool CanWrite => false;
        public override long Length => _inner.Length;
        public override long Position
        {
            get => _inner.Position;
            set => _inner.Position = value;
        }

        public override void Flush() => _inner.Flush();
        public override long Seek(long offset, SeekOrigin origin) => _inner.Seek(offset, origin);
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override int Read(byte[] buffer, int offset, int count)
        {
            var n = _inner.Read(buffer, offset, count);
            Account(n);
            return n;
        }

        public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            var n = await _inner.ReadAsync(buffer, offset, count, cancellationToken);
            Account(n);
            return n;
        }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            var n = await _inner.ReadAsync(buffer, cancellationToken);
            Account(n);
            return n;
        }

        private void Account(int n)
        {
            _read += n;
            if (_read > _maxBytes)
            {
                throw new BadHttpRequestException(
                    $"Request body exceeds the {_maxBytes}-byte limit.",
                    StatusCodes.Status413PayloadTooLarge);
            }
        }
    }
}
