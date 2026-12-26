namespace GdotChat.Application.Interfaces;

/// <summary>
/// SEC-89: Home-server-authoritative propagation of a group's SHA-256 DeliveryAccessKeyHash
/// (or null to clear after member removal/leave) to participating federated peer servers.
/// </summary>
public interface IGroupDeliveryAccessPropagator
{
    Task PropagateAsync(Guid groupId, byte[]? deliveryAccessKeyHash, CancellationToken ct = default);
}
