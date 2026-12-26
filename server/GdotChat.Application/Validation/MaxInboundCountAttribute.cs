using System.Collections;
using System.ComponentModel.DataAnnotations;

namespace GdotChat.Application.Validation;

/// <summary>
/// Declares the server-side maximum element count for an inbound request collection property.
/// Enforced both by ASP.NET Core model validation and by InboundCountCapGuardTests (SEC-85).
/// </summary>
[AttributeUsage(AttributeTargets.Property | AttributeTargets.Parameter, AllowMultiple = false, Inherited = true)]
public sealed class MaxInboundCountAttribute : ValidationAttribute
{
    public MaxInboundCountAttribute(int max)
    {
        if (max <= 0) throw new ArgumentOutOfRangeException(nameof(max), "Max inbound count must be positive.");
        Max = max;
    }

    public int Max { get; }

    protected override ValidationResult? IsValid(object? value, ValidationContext validationContext)
    {
        if (value is null or string or byte[]) return ValidationResult.Success;
        if (value is ICollection col && col.Count > Max)
            return new ValidationResult($"{validationContext.DisplayName} exceeds maximum allowed count of {Max}.");
        if (value is IEnumerable en)
        {
            var count = 0;
            foreach (var _ in en)
            {
                if (++count > Max)
                    return new ValidationResult($"{validationContext.DisplayName} exceeds maximum allowed count of {Max}.");
            }
        }
        return ValidationResult.Success;
    }
}
