using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using GdotChat.Application.Validation;

namespace GdotChat.Tests.Performance;

/// <summary>
/// PERF-43: Static guard preventing SaveChangesAsync calls inside loops unless the enclosing
/// method carries an explicit [AllowSaveChangesInLoop("reason")] attribute (no exception list).
/// </summary>
public sealed class NoSaveChangesInLoopGuardTests
{
    public sealed record Violation(string File, int Line, string Snippet);

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "package.json")))
            dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("Could not locate repo root.");
    }

    private static string StripStringsAndComments(string src)
    {
        var sb = new StringBuilder(src.Length);
        var i = 0;
        while (i < src.Length)
        {
            if (i + 1 < src.Length && src[i] == '/' && src[i + 1] == '/')
            { while (i < src.Length && src[i] != '\n') { sb.Append(' '); i++; } continue; }
            if (i + 1 < src.Length && src[i] == '/' && src[i + 1] == '*') {
                sb.Append("  "); i += 2;
                while (i + 1 < src.Length && !(src[i] == '*' && src[i + 1] == '/'))
                { sb.Append(src[i] == '\n' ? '\n' : ' '); i++; }
                if (i + 1 < src.Length) { sb.Append("  "); i += 2; } continue;
            }
            if (src[i] == '"') {
                var verbatim = i > 0 && src[i - 1] == '@';
                sb.Append(' '); i++;
                while (i < src.Length) {
                    if (verbatim && src[i] == '"' && i + 1 < src.Length && src[i + 1] == '"')
                    { sb.Append("  "); i += 2; continue; }
                    if (!verbatim && src[i] == '\\' && i + 1 < src.Length)
                    { sb.Append(src[i + 1] == '\n' ? '\n' : ' '); sb.Append(' '); i += 2; continue; }
                    if (src[i] == '"') { sb.Append(' '); i++; break; }
                    sb.Append(src[i] == '\n' ? '\n' : ' '); i++;
                }
                continue;
            }
            sb.Append(src[i]); i++;
        }
        return sb.ToString();
    }

    private static readonly Regex LoopHeaderRe = new(@"\b(for|foreach|while)\s*\(|\bdo\b", RegexOptions.Compiled);
    private static readonly Regex SaveChangesRe = new(@"\bSaveChangesAsync\s*\(", RegexOptions.Compiled);
    private static readonly Regex AttrRe = new(@"\[AllowSaveChangesInLoop\s*\(", RegexOptions.Compiled);

    public static List<Violation> ScanSource(string relativePath, string source)
    {
        var cleaned = StripStringsAndComments(source);
        var rawLines = source.Split('\n');
        var cleanLines = cleaned.Split('\n');
        var violations = new List<Violation>();
        var braceDepth = 0;
        var loopDepths = new Stack<int>();
        var pendingLoopHeader = false;
        var methodStack = new Stack<(int Depth, bool Allowed)>();
        var pendingMethodAllowed = false;
        var recentAttrLines = 0;

        for (var idx = 0; idx < cleanLines.Length; idx++)
        {
            var line = cleanLines[idx];
            if (AttrRe.IsMatch(line)) { pendingMethodAllowed = true; recentAttrLines = 12; }
            else if (recentAttrLines > 0 && --recentAttrLines == 0) pendingMethodAllowed = false;

            if (LoopHeaderRe.IsMatch(line) && !Regex.IsMatch(line, @"\}\s*while\s*\("))
                pendingLoopHeader = true;

            if (SaveChangesRe.IsMatch(line) && (loopDepths.Count > 0 || pendingLoopHeader) && !methodStack.Any(m => m.Allowed))
                violations.Add(new Violation(relativePath, idx + 1, rawLines[idx].Trim()));

            foreach (var ch in line)
            {
                if (ch == '{')
                {
                    braceDepth++;
                    if (pendingLoopHeader) { loopDepths.Push(braceDepth); pendingLoopHeader = false; }
                    else if (pendingMethodAllowed) { methodStack.Push((braceDepth, true)); pendingMethodAllowed = false; recentAttrLines = 0; }
                }
                else if (ch == ';' && pendingLoopHeader && !Regex.IsMatch(line, @"\bfor\s*\("))
                    pendingLoopHeader = false;
                else if (ch == '}')
                {
                    while (loopDepths.Count > 0 && loopDepths.Peek() == braceDepth) loopDepths.Pop();
                    while (methodStack.Count > 0 && methodStack.Peek().Depth == braceDepth) methodStack.Pop();
                    braceDepth--;
                }
            }
        }
        return violations;
    }

    private static List<Violation> ScanServerFiles()
    {
        var root = FindRepoRoot();
        var results = new List<Violation>();
        foreach (var file in Directory.EnumerateFiles(Path.Combine(root, "server"), "*.cs", SearchOption.AllDirectories))
        {
            var rel = Path.GetRelativePath(root, file).Replace('\\', '/');
            if (rel.Contains("/Migrations/", StringComparison.Ordinal) || rel.Contains("/obj/", StringComparison.Ordinal) ||
                rel.Contains("/bin/", StringComparison.Ordinal) || rel.StartsWith("server/GdotChat.Tests/", StringComparison.Ordinal))
                continue;
            results.AddRange(ScanSource(rel, File.ReadAllText(file)));
        }
        return results;
    }

    [Fact]
    public void Perf43_SelfTest_DetectsLoopSaveChangesAndRespectsAttributeAndStrings()
    {
        var bad = string.Join("\n", "class B {", "  async Task R() {", "    foreach (var x in items) {", "      await _db.SaveChangesAsync();", "    }", "  }", "}");
        Assert.Single(ScanSource("Bad.cs", bad));
        var goodAttr = string.Join("\n", "class G {", "  [AllowSaveChangesInLoop(\"Bounded batch purge for retries.\")]", "  async Task P() {", "    while (true) {", "      await _db.SaveChangesAsync();", "      break;", "    }", "  }", "}");
        Assert.Empty(ScanSource("Good.cs", goodAttr));
        var goodStr = string.Join("\n", "class S {", "  async Task R() {", "    foreach (var x in items) {", "      var s = \"await _db.SaveChangesAsync();\";", "      // await _db.SaveChangesAsync();", "    }", "    await _db.SaveChangesAsync();", "  }", "}");
        Assert.Empty(ScanSource("GoodStr.cs", goodStr));
        var braceless = string.Join("\n", "class L {", "  async Task A() {", "    foreach (var x in items)", "      Console.WriteLine(x);", "  }", "  async Task B() {", "    await _db.SaveChangesAsync();", "  }", "}");
        Assert.Empty(ScanSource("Braceless.cs", braceless));
    }

    [Fact]
    public void Perf43_AllowSaveChangesInLoopAttributes_AreVerifiedWithReasons()
    {
        var assemblies = new[] { typeof(GdotChat.Application.Services.GroupService).Assembly, typeof(GdotChat.Api.Controllers.FederationProxyController).Assembly };
        var marked = assemblies
            .SelectMany(a => a.GetTypes())
            .SelectMany(t => t.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly))
            .Select(m => (Method: m, Attr: m.GetCustomAttribute<AllowSaveChangesInLoopAttribute>()))
            .Where(x => x.Attr is not null)
            .ToList();
        Assert.Equal(3, marked.Count);
        foreach (var (m, a) in marked) Assert.True(a!.Reason.Length >= 10, $"{m.DeclaringType?.Name}.{m.Name}");
    }

    [Fact]
    public void Perf43_AllServerFilesExceptPerf40_HaveNoUndeclaredSaveChangesInLoop()
    {
        var violations = ScanServerFiles().Where(v => !v.File.EndsWith("FederationProxyController.cs", StringComparison.Ordinal)).ToList();
        Assert.True(violations.Count == 0, "Undeclared SaveChangesAsync inside loops:\n" + string.Join("\n", violations.Select(v => $"  {v.File}:{v.Line} -> {v.Snippet}")));
    }

    [Fact]
    public void Perf40_FederationProxyController_HasNoSaveChangesAsyncInLoop()
    {
        var violations = ScanServerFiles().Where(v => v.File.EndsWith("FederationProxyController.cs", StringComparison.Ordinal)).ToList();
        Assert.True(violations.Count == 0, "PERF-40: SaveChangesAsync inside domain loop:\n" + string.Join("\n", violations.Select(v => $"  {v.File}:{v.Line} -> {v.Snippet}")));
    }
}
