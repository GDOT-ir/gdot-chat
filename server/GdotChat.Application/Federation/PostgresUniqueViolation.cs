using Microsoft.EntityFrameworkCore;

namespace GdotChat.Application.Federation;

/// <summary>
/// Detects PostgreSQL unique-constraint violations (SQLSTATE 23505) without coupling
/// GdotChat.Application directly to Npgsql.
/// </summary>
public static class PostgresUniqueViolation
{
    public const string SqlState = "23505";

    public static bool IsUniqueViolation(DbUpdateException ex)
    {
        for (Exception? cur = ex.InnerException; cur is not null; cur = cur.InnerException)
        {
            var prop = cur.GetType().GetProperty("SqlState");
            if (prop?.GetValue(cur) is string state &&
                string.Equals(state, SqlState, StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }
}
