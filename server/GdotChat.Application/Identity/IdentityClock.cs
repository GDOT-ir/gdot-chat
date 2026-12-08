namespace GdotChat.Application.Identity;

/// <summary>
/// The clock for device-list time rules: pending → active (ActivatesAt), issuedAt freshness and
/// link-session expiry. One singleton per host. Its offset can only be moved by the Testing-only
/// test hook (POST v1/test-hooks/clock), so server E2E tests can jump 48 h ahead without
/// touching JWT / refresh-token lifetimes, which keep using the real clock.
/// </summary>
public sealed class IdentityClock
{
    /// <summary>The real clock (never shifted) for code constructed outside DI.</summary>
    public static readonly IdentityClock System = new(frozen: true);

    private readonly bool _frozen;
    private long _offsetMs;

    public IdentityClock() : this(frozen: false) { }

    private IdentityClock(bool frozen) => _frozen = frozen;

    public DateTimeOffset UtcNow => DateTimeOffset.UtcNow.AddMilliseconds(Interlocked.Read(ref _offsetMs));

    public long NowMs => UtcNow.ToUnixTimeMilliseconds();

    public Func<long> NowMsFunc() => () => NowMs;

    public long OffsetMs => Interlocked.Read(ref _offsetMs);

    public void SetOffset(long offsetMs)
    {
        if (_frozen) throw new InvalidOperationException("the system identity clock cannot be shifted");
        Interlocked.Exchange(ref _offsetMs, offsetMs);
    }
}
