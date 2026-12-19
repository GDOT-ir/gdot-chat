using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace GdotChat.Api.Security;

/// <summary>
/// SEC-02 privacy: rate-limit partition keys for anonymous callers are HMAC-SHA256(ip) under a random
/// key generated once per process, so raw client IPs are never kept as readable strings in the
/// limiter's in-memory partition table. The key never leaves RAM and changes on every restart.
/// Thread-safe (no shared mutable state; a fresh HMAC per call).
/// </summary>
public sealed class IpPartitionKeyHasher
{
    public const string Prefix = "ip:";
    public const string UnknownKey = "ip:unknown";
    private const int KeyBytes = 32;
    private const int OutputBytes = 16; // 128-bit: collision-safe and compact.

    private readonly byte[] _key;

    public IpPartitionKeyHasher() : this(RandomNumberGenerator.GetBytes(KeyBytes)) { }

    /// <summary>Deterministic key, for tests.</summary>
    public IpPartitionKeyHasher(byte[] key)
    {
        ArgumentNullException.ThrowIfNull(key);
        if (key.Length < 16) throw new ArgumentException("HMAC key must be at least 16 bytes.", nameof(key));
        _key = (byte[])key.Clone();
    }

    public string PartitionKey(IPAddress? ip)
    {
        if (ip is null) return UnknownKey;
        var normalized = ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
        Span<byte> hash = stackalloc byte[32];
        HMACSHA256.HashData(_key, Encoding.UTF8.GetBytes(normalized.ToString()), hash);
        return Prefix + Convert.ToHexString(hash[..OutputBytes]);
    }
}
