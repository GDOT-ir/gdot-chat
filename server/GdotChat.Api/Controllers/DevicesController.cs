using GdotChat.Api.Authorization;
using GdotChat.Api.Extensions;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.RateLimiting;

namespace GdotChat.Api.Controllers;

[Authorize(Policy = ScopePolicies.Devices)]
[ApiController]
[Route("v1/devices")]
public class DevicesController : ControllerBase
{
    /// <summary>SEC-26: 1 MiB cap for pre-key uploads (~4x headroom for 100 EC + 100 Kyber-1024 pre-keys).</summary>
    public const int MaxPreKeyUploadBodyBytes = 1_048_576;

    private readonly IDeviceService _deviceService;
    private readonly ISealedSenderService _sealedSenderService;

    public DevicesController(
        IDeviceService deviceService,
        ISealedSenderService sealedSenderService)
    {
        _deviceService = deviceService;
        _sealedSenderService = sealedSenderService;
    }

    [Authorize(Policy = ScopePolicies.Prekeys)]
    [RequireActiveDevice]
    [EnableRateLimiting("prekey-upload")]
    [RequestSizeLimit(MaxPreKeyUploadBodyBytes)]
    [EnforceBodySizeLimit(MaxPreKeyUploadBodyBytes)]
    [HttpPut("{deviceId:guid}/prekeys")]
    public async Task<IActionResult> UploadPreKeysAsync(
        Guid deviceId,
        [FromBody] UploadPreKeysRequest request,
        CancellationToken ct)
    {
        var callerDeviceId = User.GetDeviceId();
        await _deviceService.UploadPreKeysAsync(callerDeviceId, deviceId, request, ct);
        return NoContent();
    }

    /// <summary>List devices belonging to the authenticated user.</summary>
    [HttpGet("me")]
    public async Task<ActionResult<IReadOnlyList<OwnDeviceSummaryDto>>> ListMyDevicesAsync(CancellationToken ct) =>
        Ok(await _deviceService.ListDevicesForUserAsync(User.GetUserId(), ct));

    /// <summary>Round 6: register/rotate this device's sealed-delivery access key hash and policy.</summary>
    [RequireActiveDevice]
    [EnableRateLimiting("delivery-access-update")]
    [HttpPut("me/delivery-access")]
    public async Task<IActionResult> UpdateDeliveryAccessAsync(
        [FromBody] UpdateDeliveryAccessRequest request,
        CancellationToken ct)
    {
        await _sealedSenderService.UpdateDeviceDeliveryAccessAsync(User.GetDeviceId(), request, ct);
        return NoContent();
    }

    /// <summary>Round 6: read this device's sealed-delivery configuration.</summary>
    [HttpGet("me/delivery-access")]
    public async Task<ActionResult<DeliveryAccessStatusDto>> GetDeliveryAccessAsync(CancellationToken ct) =>
        Ok(await _sealedSenderService.GetDeviceDeliveryAccessAsync(User.GetDeviceId(), ct));

    /// <summary>
    /// Enforces a hard request-body byte limit in hosts without Kestrel's body-size feature
    /// (such as TestServer) alongside <see cref="RequestSizeLimitAttribute"/> in production.
    /// </summary>
    [AttributeUsage(AttributeTargets.Method)]
    private sealed class EnforceBodySizeLimitAttribute : Attribute, IAsyncResourceFilter
    {
        private readonly long _maxBytes;

        public EnforceBodySizeLimitAttribute(long maxBytes) => _maxBytes = maxBytes;

        public async Task OnResourceExecutionAsync(ResourceExecutingContext context, ResourceExecutionDelegate next)
        {
            var request = context.HttpContext.Request;
            if (request.ContentLength is long cl && cl > _maxBytes)
            {
                context.Result = new ObjectResult(new { error = "Request body exceeds the maximum allowed size" })
                {
                    StatusCode = StatusCodes.Status413PayloadTooLarge,
                };
                return;
            }

            var original = request.Body;
            request.Body = new BoundedReadStream(original, _maxBytes);
            try
            {
                await next();
            }
            finally
            {
                request.Body = original;
            }
        }

        private sealed class BoundedReadStream : Stream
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
                EnsureWithinLimit(n);
                return n;
            }

            public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
            {
                var n = await _inner.ReadAsync(buffer.AsMemory(offset, count), cancellationToken);
                EnsureWithinLimit(n);
                return n;
            }

            public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
            {
                var n = await _inner.ReadAsync(buffer, cancellationToken);
                EnsureWithinLimit(n);
                return n;
            }

            private void EnsureWithinLimit(int bytesRead)
            {
                _read += bytesRead;
                if (_read > _maxBytes)
                {
                    throw new BadHttpRequestException(
                        "Request body exceeds the maximum allowed size",
                        StatusCodes.Status413PayloadTooLarge);
                }
            }
        }
    }
}
