using System.Collections.Concurrent;

namespace GdotChat.Application.Services;

/// <summary>
/// Test-only: makes GET /v1/groups/{id}/membership stop at an older epoch for one viewer, to
/// simulate a server that withholds membership changes from some members. Only the test-hooks
/// controller (Testing environment + GDOT_TEST_HOOKS=1) writes it; in production it stays empty.
/// </summary>
public sealed class GroupMembershipHideHook
{
    private readonly ConcurrentDictionary<(Guid GroupId, Guid ViewerUserId), int> _max = new();

    public void Hide(Guid groupId, Guid viewerUserId, int maxEpoch) => _max[(groupId, viewerUserId)] = maxEpoch;

    public void Reset(Guid groupId, Guid viewerUserId) => _max.TryRemove((groupId, viewerUserId), out _);

    public int? MaxEpochFor(Guid groupId, Guid viewerUserId) =>
        _max.TryGetValue((groupId, viewerUserId), out var m) ? m : null;
}
