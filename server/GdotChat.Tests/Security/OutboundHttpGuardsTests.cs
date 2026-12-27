using System.Net;
using System.Reflection;
using System.Text.RegularExpressions;
using GdotChat.Infrastructure.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Security;

/// <summary>
/// Audit v6 ratchet guard (SEC-60): outbound HTTP client safety.
///
/// Requires every named/typed HttpClient registered in Program.cs / server DI to go through
/// OutboundHttpClientExtensions.AddSafeOutboundHttpClient (which enforces HTTPS-only,
/// AllowAutoRedirect=false, SsrfGuard connect callback, and MaxResponseContentBufferSize),
/// and bans unbounded GetStringAsync / GetByteArrayAsync / ReadAsStringAsync / ReadAsByteArrayAsync
/// on outbound clients.
///
/// SEC-60 (kt-witness in Program.cs and KtWitnessCollectorService.cs) is intentionally NOT
/// allow-listed so this guard fails until it is migrated to AddSafeOutboundHttpClient + bounded reads.
/// </summary>
public sealed class OutboundHttpGuardsTests : IClassFixture<EndpointSecurityGuardsTests.NoDbApiFactory>
{
    public sealed record AllowlistEntry(string Category, string Reason);

    public sealed record HttpViolation(
        string RelativePath,
        int Line,
        string Kind,
        string Snippet,
        string? FindingId = null,
        string? FixHint = null);

    // Genuinely non-v6 outbound clients reviewed as fixed-destination or already SsrfGuard-protected.
    // SEC-60 (kt-witness) is intentionally NOT allow-listed.
    public static readonly IReadOnlyDictionary<string, AllowlistEntry> ReviewedOutboundAllowlist =
        new Dictionary<string, AllowlistEntry>(StringComparer.Ordinal)
        {
            ["server/GdotChat.Infrastructure/Federation/FederationHttpClient.cs::new HttpClient"] = new(
                "EXISTING-SSRF-GUARD",
                "Already enforces SsrfGuard.CreateConnectCallback, AllowAutoRedirect=false, SPKI pinning, and 15s Timeout (not SEC-60)."),
            ["server/GdotChat.Infrastructure/Push/ApnsPushDispatcher.cs::new HttpClient"] = new(
                "FIXED-PUSH-VENDOR",
                "Talks only to hardcoded Apple APNs hosts, not user/config-supplied URLs (not SEC-60)."),
            ["server/GdotChat.Infrastructure/Push/ApnsPushDispatcher.cs::ReadAsStringAsync"] = new(
                "FIXED-PUSH-VENDOR",
                "Reads APNs error response body from fixed Apple endpoint (not SEC-60)."),
            ["server/GdotChat.Infrastructure/Push/FcmPushDispatcher.cs::new HttpClient"] = new(
                "FIXED-PUSH-VENDOR",
                "Talks only to hardcoded Google FCM hosts, not user/config-supplied URLs (not SEC-60)."),
        };

    public static readonly IReadOnlyDictionary<string, int> AllowlistCaps =
        new Dictionary<string, int>(StringComparer.Ordinal)
        {
            ["EXISTING-SSRF-GUARD"] = 1,
            ["FIXED-PUSH-VENDOR"] = 3,
        };

    private static readonly IReadOnlyDictionary<string, (string FindingId, string FixHint)> KnownFindingHints =
        new Dictionary<string, (string, string)>(StringComparer.OrdinalIgnoreCase)
        {
            ["server/GdotChat.Api/Program.cs"] = (
                "SEC-60",
                "Replace AddHttpClient(\"kt-witness\") with AddSafeOutboundHttpClient(\"kt-witness\") to enforce SsrfGuard, HTTPS-only, AllowAutoRedirect=false, and MaxResponseContentBufferSize."),
            ["server/GdotChat.Api/Services/KtWitnessCollectorService.cs"] = (
                "SEC-60",
                "Replace GetStringAsync with a bounded stream read (e.g. cap bytes before UTF-8 decode) and enforce HTTPS + SsrfGuard."),
        };

    private static readonly Regex BareAddHttpClient =
        new(@"\.AddHttpClient\s*(?:<[^>]+>)?\s*\(", RegexOptions.Compiled | RegexOptions.NonBacktracking);

    private static readonly Regex NewHttpClient =
        new(@"\bnew\s+HttpClient\s*[\({]", RegexOptions.Compiled | RegexOptions.NonBacktracking);

    private static readonly Regex UnboundedRead =
        new(@"\b(?:GetStringAsync|GetByteArrayAsync|ReadAsStringAsync|ReadAsByteArrayAsync)\s*\(",
            RegexOptions.Compiled | RegexOptions.NonBacktracking);

    private readonly EndpointSecurityGuardsTests.NoDbApiFactory _factory;

    public OutboundHttpGuardsTests(EndpointSecurityGuardsTests.NoDbApiFactory factory) => _factory = factory;

    public static IReadOnlyList<HttpViolation> ScanSource(string relativePath, string source)
    {
        var normalized = relativePath.Replace('\\', '/');
        if (normalized.EndsWith("OutboundHttpClientExtensions.cs", StringComparison.Ordinal))
            return Array.Empty<HttpViolation>();

        var violations = new List<HttpViolation>();
        var lines = source.Split('\n');

        for (var i = 0; i < lines.Length; i++)
        {
            var trimmed = lines[i].TrimStart();
            if (trimmed.StartsWith("//", StringComparison.Ordinal) ||
                trimmed.StartsWith("*", StringComparison.Ordinal) ||
                trimmed.StartsWith("/*", StringComparison.Ordinal))
                continue;

            if (BareAddHttpClient.IsMatch(trimmed))
                violations.Add(MakeViolation(normalized, i + 1, "AddHttpClient", trimmed));

            if (NewHttpClient.IsMatch(trimmed))
                violations.Add(MakeViolation(normalized, i + 1, "new HttpClient", trimmed));

            var readMatch = UnboundedRead.Match(trimmed);
            if (readMatch.Success)
            {
                var method = readMatch.Value.TrimEnd('(', ' ', '\t');
                violations.Add(MakeViolation(normalized, i + 1, method, trimmed));
            }
        }

        return violations;
    }

    private static HttpViolation MakeViolation(string relPath, int line, string kind, string snippet)
    {
        if (KnownFindingHints.TryGetValue(relPath, out var hint))
            return new HttpViolation(relPath, line, kind, snippet, hint.FindingId, hint.FixHint);
        return new HttpViolation(
            relPath, line, kind, snippet,
            FixHint: "Register outbound clients via OutboundHttpClientExtensions.AddSafeOutboundHttpClient and read responses with a bounded stream cap.");
    }

    private static string ViolationKey(HttpViolation v) => $"{v.RelativePath}::{v.Kind}";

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
    public async Task SharedHelper_AddSafeOutboundHttpClient_EnforcesHttpsNoRedirectSsrfAndSizeCap()
    {
        var services = new ServiceCollection();
        services.AddSafeOutboundHttpClient("synthetic-safe", new OutboundHttpOptions
        {
            MaxResponseBytes = 64 * 1024,
            Timeout = TimeSpan.FromSeconds(5),
        });
        await using var sp = services.BuildServiceProvider();

        var factory = sp.GetRequiredService<IHttpClientFactory>();
        using var client = factory.CreateClient("synthetic-safe");
        Assert.Equal(64 * 1024, client.MaxResponseContentBufferSize);
        Assert.Equal(TimeSpan.FromSeconds(5), client.Timeout);

        // Non-HTTPS must be rejected before any network call.
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            client.GetAsync("http://example.com/resource"));

        // Private/loopback IP must be blocked by SsrfGuard connect callback (defeats DNS rebinding).
        var ex = await Assert.ThrowsAnyAsync<Exception>(() =>
            client.GetAsync("https://127.0.0.1:443/resource"));
        Assert.Contains("SSRF", ex.ToString(), StringComparison.OrdinalIgnoreCase);

        // Primary handler must disable automatic redirects and attach ConnectCallback.
        var opts = sp.GetRequiredService<IOptionsMonitor<HttpClientFactoryOptions>>().Get("synthetic-safe");
        Assert.NotEmpty(opts.HttpMessageHandlerBuilderActions);
    }

    [Fact]
    public void SyntheticFixtures_PositiveAndNegative_AreClassifiedAccurately()
    {
        const string safe = """
            public static class Good {
                public void Reg(IServiceCollection s) => s.AddSafeOutboundHttpClient("good");
                // s.AddHttpClient("commented-out");
            }
            """;
        Assert.Empty(ScanSource("server/Fake/Good.cs", safe));

        const string bad = """
            public static class Bad {
                public void Reg(IServiceCollection s) => s.AddHttpClient("raw");
                public HttpClient C() => new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
                public Task<string> Read(HttpClient c) => c.GetStringAsync("https://example.com");
                public Task<byte[]> Bytes(HttpResponseMessage r) => r.Content.ReadAsByteArrayAsync();
            }
            """;
        var found = ScanSource("server/Fake/Bad.cs", bad);
        Assert.Equal(4, found.Count);
        Assert.Contains(found, v => v.Kind == "AddHttpClient" && v.Line == 2);
        Assert.Contains(found, v => v.Kind == "new HttpClient" && v.Line == 3);
        Assert.Contains(found, v => v.Kind == "GetStringAsync" && v.Line == 4);
        Assert.Contains(found, v => v.Kind == "ReadAsByteArrayAsync" && v.Line == 5);
    }

    // ───────────────────────────── SEC-111 ─────────────────────────────

    private static readonly Regex RawFederationBodyRead =
        new(@"\b(?:ReadAsStringAsync|ReadAsByteArrayAsync)\s*\(", RegexOptions.Compiled | RegexOptions.NonBacktracking);

    /// <summary>SEC-111: production federation code must read peer bodies through BoundedReadStream, never raw.</summary>
    public static IReadOnlyList<string> FindRawFederationBodyReads(string relativePath, string source)
    {
        var hits = new List<string>();
        var lines = source.Split('\n');
        for (var i = 0; i < lines.Length; i++)
        {
            var trimmed = lines[i].TrimStart();
            if (trimmed.StartsWith("//", StringComparison.Ordinal) || trimmed.StartsWith("*", StringComparison.Ordinal))
                continue;
            if (RawFederationBodyRead.IsMatch(trimmed))
                hits.Add($"{relativePath}:{i + 1}: {trimmed}");
        }
        return hits;
    }

    [Fact]
    public void SEC111_FederationProductionSources_NeverReadPeerBodiesUnbounded()
    {
        Assert.Single(FindRawFederationBodyReads("x.cs", "var s = await resp.Content.ReadAsStringAsync(ct);"));
        Assert.Single(FindRawFederationBodyReads("x.cs", "var b = await resp.Content.ReadAsByteArrayAsync(ct);"));
        Assert.Empty(FindRawFederationBodyReads("x.cs", "// ReadAsStringAsync in a comment"));

        var root = FindRepoRoot();
        var dir = Path.Combine(root, "server", "GdotChat.Infrastructure", "Federation");
        var files = Directory.EnumerateFiles(dir, "*.cs", SearchOption.AllDirectories).ToList();
        Assert.NotEmpty(files);
        var hits = files
            .SelectMany(f => FindRawFederationBodyReads(Path.GetRelativePath(root, f).Replace('\\', '/'), File.ReadAllText(f)))
            .ToList();
        Assert.True(hits.Count == 0,
            "SEC-111: raw unbounded response reads in federation code (use BoundedReadStream with a byte cap):\n" + string.Join("\n", hits));
    }

    [Fact]
    public void AllowlistCaps_MatchReviewedEntries()
    {
        var counts = ReviewedOutboundAllowlist.Values
            .GroupBy(e => e.Category, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
        Assert.Equal(AllowlistCaps.Keys.OrderBy(x => x), counts.Keys.OrderBy(x => x));
        foreach (var (cat, cap) in AllowlistCaps)
            Assert.Equal(cap, counts[cat]);
    }

    [Fact]
    public void RealDiAndServerSources_AllOutboundClientsAreHardened_CatchesSec60()
    {
        var root = FindRepoRoot();
        var serverDir = Path.Combine(root, "server");
        var violations = new List<HttpViolation>();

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
                violations.AddRange(ScanSource(rel, File.ReadAllText(file)));
            }
        }

        // Also enumerate named HttpClientFactoryOptions registered in the real WebApplicationFactory DI container.
        var configOptions = _factory.Services.GetServices<IConfigureOptions<HttpClientFactoryOptions>>();
        var registeredNames = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var opt in configOptions)
        {
            if (opt is ConfigureNamedOptions<HttpClientFactoryOptions> named && !string.IsNullOrEmpty(named.Name))
                registeredNames.Add(named.Name);
            else
            {
                var nameProp = opt.GetType().GetProperty("Name", BindingFlags.Public | BindingFlags.Instance);
                var val = nameProp?.GetValue(opt) as string;
                if (!string.IsNullOrEmpty(val))
                    registeredNames.Add(val);
            }
        }

        var unallowlisted = violations.Where(v => !ReviewedOutboundAllowlist.ContainsKey(ViolationKey(v))).ToList();
        var foundKeys = violations.Select(ViolationKey).ToHashSet(StringComparer.Ordinal);
        var stale = ReviewedOutboundAllowlist.Keys.Where(k => !foundKeys.Contains(k)).ToList();

        Assert.True(stale.Count == 0,
            "Stale outbound HTTP allow-list entries (remove and lower cap): " + string.Join(", ", stale));

        // Verify any named DI client also has MaxResponseContentBufferSize < default (2 GiB) and HttpsOnly handler.
        var unsafeDiClients = new List<string>();
        var factory = _factory.Services.GetRequiredService<IHttpClientFactory>();
        var monitor = _factory.Services.GetRequiredService<IOptionsMonitor<HttpClientFactoryOptions>>();
        foreach (var name in registeredNames)
        {
            using var client = factory.CreateClient(name);
            var opts = monitor.Get(name);
            var hasSizeCap = client.MaxResponseContentBufferSize <= OutboundHttpOptions.HardMaxResponseBytes;
            var hasPrimaryAction = opts.HttpMessageHandlerBuilderActions.Count > 0;
            if (!hasSizeCap || !hasPrimaryAction)
            {
                var hint = name == "kt-witness" ? "SEC-60" : "OUTBOUND-HTTP";
                unsafeDiClients.Add(
                    $"  [{hint}] DI HttpClient '{name}': hasSizeCap={hasSizeCap} (buffer={client.MaxResponseContentBufferSize}), hasHardenedHandler={hasPrimaryAction}. " +
                    "Fix: Register via OutboundHttpClientExtensions.AddSafeOutboundHttpClient.");
            }
        }

        if (unallowlisted.Count > 0 || unsafeDiClients.Count > 0)
        {
            var lines = unallowlisted.Select(v =>
                $"  [{(v.FindingId ?? "OUTBOUND-HTTP")}] {v.RelativePath}:{v.Line} ({v.Kind}) — Fix: {v.FixHint}")
                .Concat(unsafeDiClients)
                .ToList();
            Assert.Fail("Unhardened outbound HTTP client usage detected:\n" + string.Join("\n", lines));
        }
    }
}

