using System.Diagnostics;
using System.Reflection;
using System.Text.RegularExpressions;
using GdotChat.Application.Options;

namespace GdotChat.Tests.Security;

/// <summary>
/// Audit v6 ratchet guard (SEC-58): server regex safety.
///
/// Every regex declaration or static regex call in non-test server projects must specify either
/// a finite matchTimeout (matchTimeoutMilliseconds / TimeSpan) or RegexOptions.NonBacktracking.
/// Also strictly fuzzes FederationDomain.TryNormalize against bidi/format chars, Unicode lookalikes,
/// punctuation matching unescaped dots, empty labels, overlong names, and backtracking inputs.
///
/// SEC-58 (FederationDomain.HostnameRegex) is intentionally NOT allow-listed so this guard fails
/// until the regex is fixed.
/// </summary>
public sealed class RegexSafetyGuardsTests
{
    public sealed record AllowlistEntry(string Category, string Reason);

    public sealed record RegexViolation(
        string RelativePath,
        int Line,
        string Kind,
        string Snippet,
        string? FindingId = null,
        string? FixHint = null);

    // Non-v6, mathematically linear / strictly bounded patterns reviewed as safe to retain until next touch.
    // SEC-58 (FederationOptions.cs) is deliberately NOT in this list.
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> ReviewedLinearAllowlist =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            ["server/GdotChat.Infrastructure/Persistence/SlowQueryInterceptor.cs::GeneratedRegex::\\s+"] = new(
                "BOUNDED-LINEAR",
                "Single greedy whitespace class used internally to collapse EF Core SQL log lines (not untrusted input)."),
            ["server/GdotChat.Api/Controllers/UpdatesController.cs::GeneratedRegex::^[a-z0-9_-]{1,32}$"] = new(
                "BOUNDED-LINEAR",
                "Anchored fixed-length 1..32 char character class; linear time with no nested quantifiers."),
            ["server/GdotChat.Application/Identity/UsernameRules.cs::GeneratedRegex::^[a-z][a-z0-9_]{2,31}$"] = new(
                "BOUNDED-LINEAR",
                "Anchored fixed-length 3..32 char username rule; linear time with no nested quantifiers."),
            ["server/GdotChat.Application/Federation/RelayEnvelopeCrypto.cs::GeneratedRegex::^/v1/s2s/groups/[0-9a-fA-F-]{36}/(messages|sync)$"] = new(
                "BOUNDED-LINEAR",
                "Anchored fixed-length UUID path matcher; linear time with no nested quantifiers."),
        };

    public static readonly IReadOnlyDictionary<string, int> AllowlistCaps =
        new Dictionary<string, int>(StringComparer.Ordinal)
        {
            ["BOUNDED-LINEAR"] = 4,
        };

    private static readonly IReadOnlyDictionary<string, (string FindingId, string FixHint)> KnownFindingHints =
        new Dictionary<string, (string, string)>(StringComparer.OrdinalIgnoreCase)
        {
            ["server/GdotChat.Application/Options/FederationOptions.cs"] = (
                "SEC-58",
                "Escape the literal dot (\\.), add matchTimeoutMilliseconds (e.g. 250) or RegexOptions.NonBacktracking, and restrict hostnames strictly to ASCII DNS labels."),
        };

    private static readonly Regex GeneratedRegexAttr =
        new(@"\[GeneratedRegex\((?<args>(?:""[^""]*""|@""(?:""""|[^""])*""|[^\)])+)\)\]",
            RegexOptions.Compiled | RegexOptions.NonBacktracking);

    private static readonly Regex NewRegexCall =
        new(@"\bnew\s+Regex\s*\((?<args>[^;\n]*)\)",
            RegexOptions.Compiled | RegexOptions.NonBacktracking);

    private static readonly Regex StaticRegexCall =
        new(@"\bRegex\.(?<method>IsMatch|Match|Matches|Replace|Split)\s*\((?<args>[^;\n]*)\)",
            RegexOptions.Compiled | RegexOptions.NonBacktracking);

    private static readonly Regex FirstStringLiteral =
        new(@"@""(?:""""|[^""])*""|""(?:\\.|[^""\\])*""",
            RegexOptions.Compiled | RegexOptions.NonBacktracking);

    public static IReadOnlyList<RegexViolation> ScanSource(string relativePath, string source)
    {
        var violations = new List<RegexViolation>();
        var normalizedPath = relativePath.Replace('\\', '/');
        var lines = source.Split('\n');

        for (var i = 0; i < lines.Length; i++)
        {
            var line = lines[i];
            var trimmed = line.TrimStart();
            if (trimmed.StartsWith("//", StringComparison.Ordinal) ||
                trimmed.StartsWith("*", StringComparison.Ordinal) ||
                trimmed.StartsWith("/*", StringComparison.Ordinal))
            {
                continue;
            }

            foreach (Match m in GeneratedRegexAttr.Matches(line))
            {
                var args = m.Groups["args"].Value;
                if (HasTimeoutOrNonBacktracking(args, isGeneratedRegex: true)) continue;
                var pat = ExtractPatternKey(args);
                violations.Add(CreateViolation(normalizedPath, i + 1, "GeneratedRegex", pat));
            }

            foreach (Match m in NewRegexCall.Matches(line))
            {
                var args = m.Groups["args"].Value;
                if (HasTimeoutOrNonBacktracking(args, isGeneratedRegex: false)) continue;
                var pat = ExtractPatternKey(args);
                violations.Add(CreateViolation(normalizedPath, i + 1, "new Regex", pat));
            }

            foreach (Match m in StaticRegexCall.Matches(line))
            {
                var args = m.Groups["args"].Value;
                if (HasTimeoutOrNonBacktracking(args, isGeneratedRegex: false)) continue;
                var method = m.Groups["method"].Value;
                violations.Add(CreateViolation(normalizedPath, i + 1, "Regex." + method, trimmed));
            }
        }

        return violations;
    }

    private static bool HasTimeoutOrNonBacktracking(string args, bool isGeneratedRegex)
    {
        if (args.Contains("NonBacktracking", StringComparison.Ordinal)) return true;
        if (args.Contains("matchTimeout", StringComparison.OrdinalIgnoreCase)) return true;
        if (args.Contains("TimeSpan.", StringComparison.Ordinal)) return true;
        if (args.Contains("new TimeSpan", StringComparison.Ordinal)) return true;
        if (isGeneratedRegex)
        {
            // [GeneratedRegex(pattern, options, matchTimeoutMilliseconds)] or named arg
            var argCount = CountTopLevelArgs(args);
            if (argCount >= 3) return true;
        }
        return false;
    }

    private static int CountTopLevelArgs(string args)
    {
        var count = 1;
        var inString = false;
        var verbatim = false;
        var depth = 0;
        for (var i = 0; i < args.Length; i++)
        {
            var c = args[i];
            if (inString)
            {
                if (verbatim)
                {
                    if (c == '"')
                    {
                        if (i + 1 < args.Length && args[i + 1] == '"') { i++; continue; }
                        inString = false;
                        verbatim = false;
                    }
                }
                else
                {
                    if (c == '\\') { i++; continue; }
                    if (c == '"') inString = false;
                }
                continue;
            }
            if (c == '"')
            {
                inString = true;
                verbatim = i > 0 && args[i - 1] == '@';
            }
            else if (c is '(' or '[' or '{') depth++;
            else if (c is ')' or ']' or '}') depth--;
            else if (c == ',' && depth == 0) count++;
        }
        return count;
    }

    private static string ExtractPatternKey(string args)
    {
        var m = FirstStringLiteral.Match(args);
        if (!m.Success) return args.Trim();
        var raw = m.Value;
        if (raw.StartsWith("@\"", StringComparison.Ordinal) && raw.EndsWith('"'))
            return raw[2..^1].Replace("\"\"", "\"");
        if (raw.StartsWith('"') && raw.EndsWith('"'))
            return raw[1..^1];
        return raw;
    }

    private static RegexViolation CreateViolation(string relPath, int line, string kind, string snippet)
    {
        if (KnownFindingHints.TryGetValue(relPath, out var hint))
            return new RegexViolation(relPath, line, kind, snippet, hint.FindingId, hint.FixHint);
        return new RegexViolation(
            relPath, line, kind, snippet,
            FixHint: "Specify a finite matchTimeout (e.g. matchTimeoutMilliseconds: 250 / TimeSpan.FromMilliseconds(250)) or RegexOptions.NonBacktracking.");
    }

    private static string ViolationKey(RegexViolation v) => $"{v.RelativePath}::{v.Kind}::{v.Snippet}";

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "package.json")) &&
                Directory.Exists(Path.Combine(dir.FullName, "server")))
                return dir.FullName;
            dir = dir.Parent;
        }
        throw new InvalidOperationException("Could not locate repository root.");
    }

    [Fact]
    public void SyntheticFixtures_PositiveAndNegative_AreClassifiedAccurately()
    {
        const string safeSource = """
            using System.Text.RegularExpressions;
            public static partial class SafeSample {
                [GeneratedRegex(@"^[a-z]+$", RegexOptions.CultureInvariant, matchTimeoutMilliseconds: 100)]
                private static partial Regex A();
                [GeneratedRegex(@"^[a-z]+$", RegexOptions.NonBacktracking)]
                private static partial Regex B();
                private static readonly Regex C = new Regex("abc", RegexOptions.Compiled, TimeSpan.FromMilliseconds(50));
                private static readonly Regex D = new Regex("abc", RegexOptions.NonBacktracking);
                public static bool Check(string s) => Regex.IsMatch(s, "abc", RegexOptions.None, TimeSpan.FromMilliseconds(50));
            }
            """;
        Assert.Empty(ScanSource("server/Fake/Safe.cs", safeSource));

        const string unsafeSource = """
            using System.Text.RegularExpressions;
            public static partial class UnsafeSample {
                // [GeneratedRegex(@"ignored-comment")]
                [GeneratedRegex(@"^(a+)+$")]
                private static partial Regex BadAttr();
                private static readonly Regex BadCtor = new Regex("^(a+)+$", RegexOptions.Compiled);
                public static bool BadStatic(string s) => Regex.IsMatch(s, "^(a+)+$");
            }
            """;
        var found = ScanSource("server/Fake/Unsafe.cs", unsafeSource);
        Assert.Equal(3, found.Count);
        Assert.Contains(found, v => v.Kind == "GeneratedRegex" && v.Line == 4);
        Assert.Contains(found, v => v.Kind == "new Regex" && v.Line == 6);
        Assert.Contains(found, v => v.Kind == "Regex.IsMatch" && v.Line == 7);
    }

    [Fact]
    public void AllowlistCaps_MatchReviewedEntries()
    {
        var counts = ReviewedLinearAllowlist.Values
            .GroupBy(e => e.Category, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
        Assert.Equal(AllowlistCaps.Keys.OrderBy(x => x), counts.Keys.OrderBy(x => x));
        foreach (var (cat, cap) in AllowlistCaps)
            Assert.Equal(cap, counts[cat]);
    }

    [Fact]
    public void ServerSources_AllRegexesHaveTimeoutOrNonBacktracking_CatchesSec58()
    {
        var root = FindRepoRoot();
        var serverDir = Path.Combine(root, "server");
        var allViolations = new List<RegexViolation>();

        foreach (var projDir in Directory.EnumerateDirectories(serverDir, "GdotChat.*"))
        {
            if (Path.GetFileName(projDir).Equals("GdotChat.Tests", StringComparison.OrdinalIgnoreCase))
                continue;
            foreach (var file in Directory.EnumerateFiles(projDir, "*.cs", SearchOption.AllDirectories))
            {
                if (file.Contains(Path.DirectorySeparatorChar + "obj" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
                    file.Contains(Path.DirectorySeparatorChar + "bin" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                    continue;
                var rel = Path.GetRelativePath(root, file).Replace('\\', '/');
                var text = File.ReadAllText(file);
                allViolations.AddRange(ScanSource(rel, text));
            }
        }

        // Also inspect runtime Regex objects returned by static parameterless Regex helpers in FederationDomain.
        var hostMethod = typeof(FederationDomain).GetMethod("HostnameRegex", BindingFlags.Static | BindingFlags.NonPublic);
        Assert.NotNull(hostMethod);
        var hostRegex = Assert.IsAssignableFrom<Regex>(hostMethod!.Invoke(null, null));
        var reflectionUnbounded =
            hostRegex.MatchTimeout == Regex.InfiniteMatchTimeout &&
            !hostRegex.Options.HasFlag(RegexOptions.NonBacktracking);

        var unallowlisted = allViolations
            .Where(v => !ReviewedLinearAllowlist.ContainsKey(ViolationKey(v)))
            .ToList();

        var foundKeys = allViolations.Select(ViolationKey).ToHashSet(StringComparer.Ordinal);
        var stale = ReviewedLinearAllowlist.Keys.Where(k => !foundKeys.Contains(k)).ToList();

        Assert.True(stale.Count == 0,
            "Stale regex allow-list entries (remove and lower cap): " + string.Join(", ", stale));

        if (unallowlisted.Count > 0 || reflectionUnbounded)
        {
            var lines = unallowlisted.Select(v =>
                $"  [{(v.FindingId ?? "REGEX-TIMEOUT")}] {v.RelativePath}:{v.Line} ({v.Kind}: {v.Snippet}) — Fix: {v.FixHint}").ToList();
            if (reflectionUnbounded)
            {
                lines.Add("  [SEC-58] FederationDomain.HostnameRegex() reflection check: MatchTimeout=InfiniteMatchTimeout and NonBacktracking=false.");
            }
            Assert.Fail("Unbounded server regex(es) detected:\n" + string.Join("\n", lines));
        }
    }

    [Fact]
    public void FederationDomain_TryNormalize_AcceptsValidDomains()
    {
        Assert.True(FederationDomain.TryNormalize("peer.example.com", out var d1));
        Assert.Equal("peer.example.com", d1);
        Assert.True(FederationDomain.TryNormalize("a-b.example.org:8443", out var d2));
        Assert.Equal("a-b.example.org:8443", d2);
        Assert.True(FederationDomain.TryNormalize("localhost:5000", out var d3));
        Assert.Equal("localhost:5000", d3);
        Assert.True(FederationDomain.TryNormalize("peer.example.com.", out var d4));
        Assert.Equal("peer.example.com", d4);
    }

    [Fact]
    public void FederationDomain_TryNormalize_RejectsMalformedUnicodeAndPathologicalInputs_Sec58()
    {
        // Strict SEC-58 fuzz assertions (no KnownGaps): must reject every unsafe hostname.
        var badInputs = new (string Label, string Input)[]
        {
            ("bidi-RLO", "evil\u202E.example.com"),
            ("zero-width-space", "evil\u200B.example.com"),
            ("bidi-isolate", "\u2066a.example.com\u2069"),
            ("cyrillic-lookalike", "ex\u0430mple.com"),
            ("fullwidth-lookalike", "\uFF45xample.com"),
            ("underscore-as-dot", "a_b"),
            ("dollar-as-dot", "a$b"),
            ("bang-as-dot", "foo!bar"),
            ("asterisk-as-dot", "example*com"),
            ("plus-as-dot", "example+com"),
            ("leading-empty-label", ".example.com"),
            ("double-dot-empty-label", "example..com"),
            ("overlong-254", new string('a', 250) + ".com"),
            ("overlong-label-64", new string('a', 64) + ".com"),
        };

        var failures = new List<string>();
        foreach (var (label, input) in badInputs)
        {
            if (FederationDomain.TryNormalize(input, out var normalized))
            {
                failures.Add($"  [SEC-58] accepted {label} (normalized='{normalized}')");
            }
        }

        // Backtracking / ReDoS guard: pathological input must be rejected in < 100 ms.
        var pathological = "a" + string.Concat(Enumerable.Repeat("a-", 200)) + "!";
        var sw = Stopwatch.StartNew();
        var acceptedPathological = FederationDomain.TryNormalize(pathological, out _);
        sw.Stop();
        if (acceptedPathological)
            failures.Add("  [SEC-58] accepted pathological backtracking input.");
        if (sw.ElapsedMilliseconds >= 100)
            failures.Add($"  [SEC-58] pathological input took {sw.ElapsedMilliseconds}ms (>= 100ms limit).");

        if (failures.Count > 0)
        {
            Assert.Fail(
                "SEC-58 FederationDomain.TryNormalize rejected-input violations in " +
                "server/GdotChat.Application/Options/FederationOptions.cs:216-233:\n" +
                string.Join("\n", failures) +
                "\nFix: Escape the literal dot (\\.), add matchTimeoutMilliseconds / NonBacktracking, " +
                "and verify every host character is strictly ASCII [a-z0-9.-].");
        }
    }
}

