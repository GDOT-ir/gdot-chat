using System.Collections.Concurrent;
using System.Data.Common;
using Microsoft.EntityFrameworkCore.Diagnostics;

namespace GdotChat.Tests.Performance;

/// <summary>
/// Test-only EF Core DbCommandInterceptor that counts SQL commands executed within an async scope.
/// Uses AsyncLocal so parallel test helpers never cross-contaminate counts; note that ASP.NET
/// TestServer shares the logical AsyncLocal context across in-process HTTP requests.
/// </summary>
public sealed class SqlCommandCounterInterceptor : DbCommandInterceptor
{
    private Scope? _activeScope;

    public sealed class Scope : IDisposable
    {
        private readonly SqlCommandCounterInterceptor _owner;
        private readonly Scope? _previous;
        private readonly ConcurrentQueue<string> _commands = new();
        private int _count;

        internal Scope(SqlCommandCounterInterceptor owner, Scope? previous)
        {
            _owner = owner;
            _previous = previous;
        }

        public int Count => Volatile.Read(ref _count);
        public IReadOnlyList<string> Commands => _commands.ToArray();

        internal void Record(string commandText)
        {
            Interlocked.Increment(ref _count);
            var trimmed = (commandText ?? string.Empty).ReplaceLineEndings(" ").Trim();
            _commands.Enqueue(trimmed.Length <= 160 ? trimmed : trimmed[..160] + "...");
        }

        public void Dispose() => Volatile.Write(ref _owner._activeScope, _previous);
    }

    public Scope BeginScope()
    {
        var scope = new Scope(this, Volatile.Read(ref _activeScope));
        Volatile.Write(ref _activeScope, scope);
        return scope;
    }

    private void Record(DbCommand command) => Volatile.Read(ref _activeScope)?.Record(command.CommandText);

    public override DbDataReader ReaderExecuted(DbCommand command, CommandExecutedEventData eventData, DbDataReader result)
    {
        Record(command);
        return result;
    }

    public override ValueTask<DbDataReader> ReaderExecutedAsync(
        DbCommand command, CommandExecutedEventData eventData, DbDataReader result, CancellationToken cancellationToken = default)
    {
        Record(command);
        return new ValueTask<DbDataReader>(result);
    }

    public override int NonQueryExecuted(DbCommand command, CommandExecutedEventData eventData, int result)
    {
        Record(command);
        return result;
    }

    public override ValueTask<int> NonQueryExecutedAsync(
        DbCommand command, CommandExecutedEventData eventData, int result, CancellationToken cancellationToken = default)
    {
        Record(command);
        return new ValueTask<int>(result);
    }

    public override object? ScalarExecuted(DbCommand command, CommandExecutedEventData eventData, object? result)
    {
        Record(command);
        return result;
    }

    public override ValueTask<object?> ScalarExecutedAsync(
        DbCommand command, CommandExecutedEventData eventData, object? result, CancellationToken cancellationToken = default)
    {
        Record(command);
        return new ValueTask<object?>(result);
    }
}
