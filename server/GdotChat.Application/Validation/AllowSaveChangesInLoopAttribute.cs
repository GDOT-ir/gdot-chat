namespace GdotChat.Application.Validation;

/// <summary>
/// Explicitly declares that a method intentionally invokes SaveChangesAsync inside a loop
/// (bounded batch purging or chained-epoch transactions). Verified by NoSaveChangesInLoopGuardTests (PERF-43).
/// </summary>
[AttributeUsage(AttributeTargets.Method, AllowMultiple = false, Inherited = false)]
public sealed class AllowSaveChangesInLoopAttribute : Attribute
{
    public AllowSaveChangesInLoopAttribute(string reason)
    {
        if (string.IsNullOrWhiteSpace(reason) || reason.Trim().Length < 10)
            throw new ArgumentException("AllowSaveChangesInLoop requires a meaningful reason (at least 10 chars).", nameof(reason));
        Reason = reason.Trim();
    }

    public string Reason { get; }
}
