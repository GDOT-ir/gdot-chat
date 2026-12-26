namespace GdotChat.Infrastructure.Persistence;

/// <summary>
/// Declares a uniqueness invariant on an EF Core entity configuration. Verified against the built
/// EF Core model by UniqueIndexInvariantGuardTests (PERF-42) so comments never drift from schema.
/// </summary>
[AttributeUsage(AttributeTargets.Class, AllowMultiple = true, Inherited = false)]
public sealed class ExpectUniqueIndexAttribute : Attribute
{
    public ExpectUniqueIndexAttribute(params string[] properties)
    {
        if (properties.Length == 0)
            throw new ArgumentException("At least one property name is required.", nameof(properties));
        Properties = properties;
    }

    public string[] Properties { get; }
    public string? Filter { get; init; }
}
