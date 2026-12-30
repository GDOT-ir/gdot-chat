namespace GdotChat.Domain.Entities;

/// <summary>
/// Durable PIR online-status slot assignment (userId -> slotIndex). Loaded into the in-memory
/// slot registry at startup so assignments survive server restarts. Stores no slot contents.
/// </summary>
public class PirSlotAssignment
{
    public Guid UserId { get; set; }

    public int SlotIndex { get; set; }
}
