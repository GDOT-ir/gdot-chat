using System.Collections;
using System.ComponentModel.DataAnnotations;
using System.Reflection;
using GdotChat.Application.DTOs;
using GdotChat.Application.Validation;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-85: Reflection guard requiring every collection property on inbound *Request / *Input DTOs
/// (and nested DTOs used inside requests) to declare [MaxInboundCount(n)].
/// </summary>
public sealed class InboundCountCapGuardTests
{
    private static bool IsCollectionProp(PropertyInfo p)
    {
        var t = p.PropertyType;
        if (t == typeof(string) || t == typeof(byte[]) || t == typeof(ReadOnlyMemory<byte>)) return false;
        return typeof(IEnumerable).IsAssignableFrom(t);
    }

    public static List<string> FindUncappedCollections(IEnumerable<Type> dtoTypes)
    {
        var visited = new HashSet<Type>();
        var queue = new Queue<Type>(dtoTypes);
        var issues = new List<string>();

        while (queue.Count > 0)
        {
            var type = queue.Dequeue();
            if (!visited.Add(type)) continue;
            foreach (var prop in type.GetProperties(BindingFlags.Public | BindingFlags.Instance))
            {
                if (IsCollectionProp(prop))
                {
                    var attr = prop.GetCustomAttribute<MaxInboundCountAttribute>()
                        ?? type.GetConstructors().SelectMany(c => c.GetParameters())
                            .FirstOrDefault(p => string.Equals(p.Name, prop.Name, StringComparison.OrdinalIgnoreCase))
                            ?.GetCustomAttribute<MaxInboundCountAttribute>();
                    if (attr is null || attr.Max <= 0)
                        issues.Add($"{type.Name}.{prop.Name} ({prop.PropertyType.Name}) is missing [MaxInboundCount(n)].");
                    if (prop.PropertyType.IsGenericType)
                    {
                        var elem = prop.PropertyType.GetGenericArguments()[0];
                        if (elem.Namespace == "GdotChat.Application.DTOs" && !elem.IsEnum)
                            queue.Enqueue(elem);
                    }
                }
                else if (prop.PropertyType.Namespace == "GdotChat.Application.DTOs" && !prop.PropertyType.IsEnum)
                {
                    queue.Enqueue(prop.PropertyType);
                }
            }
        }
        return issues;
    }

    private sealed record SyntheticUncappedRequest(IReadOnlyList<string> Items);
    private sealed record SyntheticCappedRequest([MaxInboundCount(3)] IReadOnlyList<string> Items);

    [Fact]
    public void Sec85_SelfTest_RejectsUncappedAndValidatesMaxPlusOne()
    {
        Assert.Single(FindUncappedCollections([typeof(SyntheticUncappedRequest)]));
        Assert.Empty(FindUncappedCollections([typeof(SyntheticCappedRequest)]));

        var attr = typeof(SyntheticCappedRequest).GetConstructors()[0].GetParameters()[0].GetCustomAttribute<MaxInboundCountAttribute>();
        Assert.NotNull(attr);
        Assert.True(Validator.TryValidateValue(new[] { "a", "b", "c" }, new ValidationContext(new object()) { MemberName = "Items" }, new List<ValidationResult>(), [attr!]));
        var badResults = new List<ValidationResult>();
        Assert.False(Validator.TryValidateValue(new[] { "a", "b", "c", "d" }, new ValidationContext(new object()) { MemberName = "Items" }, badResults, [attr!]));
        Assert.NotEmpty(badResults);
    }

    [Fact]
    public void Sec85_NonFederationRequestDtos_HaveMaxInboundCountOnAllCollections()
    {
        var dtoTypes = typeof(CreateGroupRequest).Assembly.GetTypes()
            .Where(t => t.Namespace == "GdotChat.Application.DTOs")
            .Where(t => t.Name.EndsWith("Request", StringComparison.Ordinal) || t.Name.EndsWith("Input", StringComparison.Ordinal))
            .Where(t => t != typeof(S2SGroupSyncRequest) && t != typeof(FederatedGroupSyncRequest)
                && t != typeof(S2SGroupMessagesRequest) && t != typeof(FederatedGroupSendRequest)
                && t != typeof(S2SRouteAnnouncementRequest) && t != typeof(RelayOuterEnvelope))
            .ToList();

        var issues = FindUncappedCollections(dtoTypes);
        Assert.True(issues.Count == 0, "Uncapped inbound DTO collections:\n" + string.Join("\n", issues));
    }

    [Fact]
    public void Sec78_FederationRequestDtos_HaveMaxInboundCountOnAllCollections()
    {
        Type[] fedRequests =
        [
            typeof(S2SGroupSyncRequest),
            typeof(FederatedGroupSyncRequest),
            typeof(S2SGroupMessagesRequest),
            typeof(FederatedGroupSendRequest),
            typeof(S2SRouteAnnouncementRequest),
            typeof(RelayOuterEnvelope),
        ];
        var issues = FindUncappedCollections(fedRequests);
        Assert.True(issues.Count == 0, "SEC-78 uncapped federation inbound DTO collections:\n" + string.Join("\n", issues));
    }
}
