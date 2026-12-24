using System.Text.RegularExpressions;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-17: production Docker Compose hardening contract for deploy/docker-compose.prod.yml.
///  - Every service drops all Linux capabilities (cap_drop: ALL) and sets no-new-privileges; cap_add
///    is limited to the minimal capabilities verified live for caddy, postgres, glitchtip-postgres,
///    minio-kms-perms, and minio-kms-init.
///  - Every service runs with a read-only root filesystem plus small noexec,nosuid tmpfs mounts.
///  - gdot-internal is internal: true (no outbound internet); storage/cache services attach only to
///    it, while edge/published-port services also attach to gdot-edge.
///  - glitchtip-redis requires GLITCHTIP_REDIS_PASSWORD (fail-fast) and GlitchTip connects with it.
///  - GLITCHTIP_DOMAIN is a bare hostname everywhere (caddy as-is, GlitchTip with https://).
/// Pure file-content checks; no Docker, no network, and no .env file is read.
/// </summary>
public class ComposeHardeningSec17Tests
{
    private static readonly string[] AllServices =
    [
        "caddy", "api", "postgres", "minio", "minio-kms-perms", "minio-kms-init", "redis",
        "prometheus", "postgres_exporter", "grafana", "glitchtip-postgres", "glitchtip-redis",
        "glitchtip-migrate", "glitchtip-web",
    ];

    private static readonly string[] InternalOnlyServices =
    [
        "postgres", "minio", "minio-kms-perms", "minio-kms-init", "redis", "postgres_exporter",
        "glitchtip-postgres", "glitchtip-redis", "glitchtip-migrate",
    ];

    private static readonly string[] EdgeServices =
    [
        "caddy", "api", "prometheus", "grafana", "glitchtip-web",
    ];

    private static readonly HashSet<string> AllowedAddedCapabilities = new(StringComparer.Ordinal)
    {
        "NET_BIND_SERVICE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID",
    };

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "deploy", "docker-compose.prod.yml"))
                && Directory.Exists(Path.Combine(dir.FullName, "server")))
                return dir.FullName;
            dir = dir.Parent;
        }
        throw new InvalidOperationException("Could not locate repo root from " + AppContext.BaseDirectory);
    }

    private static string Compose() =>
        File.ReadAllText(Path.Combine(RepoRoot(), "deploy", "docker-compose.prod.yml")).Replace("\r\n", "\n");

    /// <summary>Lines of a block whose header is exactly <paramref name="header"/>, excluding the header.</summary>
    private static List<string> Block(IReadOnlyList<string> lines, string header)
    {
        var indent = header.Length - header.TrimStart().Length;
        var start = -1;
        for (var i = 0; i < lines.Count; i++)
            if (lines[i] == header) { start = i; break; }
        Assert.True(start >= 0, $"block '{header.Trim()}' not found");
        var end = start + 1;
        while (end < lines.Count)
        {
            var line = lines[end];
            if (line.Trim().Length > 0 && line.Length - line.TrimStart().Length <= indent) break;
            end++;
        }
        return lines.Skip(start + 1).Take(end - start - 1).ToList();
    }

    private static List<string> TopLevel(string name) => Block(Compose().Split('\n'), name + ":");

    private static List<string> Service(string name) => Block(TopLevel("services"), "  " + name + ":");

    /// <summary>Service lines without comment-only lines, so documentation cannot satisfy a check.</summary>
    private static List<string> Code(string service) =>
        Service(service).Where(l => !l.TrimStart().StartsWith('#')).ToList();

    /// <summary>Items of a 4-space list key (e.g. cap_drop) of a service, quotes stripped.</summary>
    private static List<string> ListItems(List<string> service, string key)
    {
        var result = new List<string>();
        var start = service.FindIndex(l => l == "    " + key + ":");
        if (start < 0)
        {
            var inline = service.FirstOrDefault(l => l.StartsWith("    " + key + ": [", StringComparison.Ordinal));
            if (inline is null) return result;
            var inner = inline[(inline.IndexOf('[') + 1)..inline.LastIndexOf(']')];
            return inner.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                .Select(Unquote).ToList();
        }
        for (var i = start + 1; i < service.Count; i++)
        {
            var line = service[i];
            if (line.Trim().Length == 0) continue;
            if (!line.StartsWith("      - ", StringComparison.Ordinal)) break;
            result.Add(Unquote(line[8..].Trim()));
        }
        return result;
    }

    /// <summary>
    /// SEC-21: network names a service attaches to, accepting both the list form ("- gdot-edge") and the
    /// mapping form ("gdot-edge:" with ipv4_address) used to pin static IPs.
    /// </summary>
    private static List<string> NetworkNames(List<string> service)
    {
        var list = ListItems(service, "networks");
        if (list.Count > 0) return list;
        var result = new List<string>();
        var start = service.FindIndex(l => l == "    networks:");
        if (start < 0) return result;
        for (var i = start + 1; i < service.Count; i++)
        {
            var line = service[i];
            if (line.Trim().Length == 0 || line.TrimStart().StartsWith('#')) continue;
            var indent = line.Length - line.TrimStart().Length;
            if (indent <= 4) break;
            if (indent == 6 && line.TrimEnd().EndsWith(':'))
                result.Add(Unquote(line.Trim()[..^1]));
        }
        return result;
    }

    private static string Unquote(string v) =>
        v.Length >= 2 && ((v[0] == '"' && v[^1] == '"') || (v[0] == '\'' && v[^1] == '\'')) ? v[1..^1] : v;

    private static string? Scalar(List<string> service, string key)
    {
        var line = service.FirstOrDefault(l => l.StartsWith("    " + key + ":", StringComparison.Ordinal));
        return line is null ? null : Unquote(line[(line.IndexOf(':') + 1)..].Trim());
    }

    // ================================================================ service inventory

    [Fact]
    public void Compose_declares_exactly_the_expected_services()
    {
        var services = TopLevel("services")
            .Where(l => l.Trim().Length > 0 && !l.TrimStart().StartsWith('#'))
            .Where(l => l.Length - l.TrimStart().Length == 2 && l.TrimEnd().EndsWith(':'))
            .Select(l => l.Trim()[..^1])
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToList();
        Assert.Equal(AllServices.OrderBy(s => s, StringComparer.Ordinal), services);
    }

    // ================================================================ capabilities & privileges

    [Theory]
    [InlineData("caddy")]
    [InlineData("api")]
    [InlineData("postgres")]
    [InlineData("minio")]
    [InlineData("minio-kms-perms")]
    [InlineData("minio-kms-init")]
    [InlineData("redis")]
    [InlineData("prometheus")]
    [InlineData("postgres_exporter")]
    [InlineData("grafana")]
    [InlineData("glitchtip-postgres")]
    [InlineData("glitchtip-redis")]
    [InlineData("glitchtip-migrate")]
    [InlineData("glitchtip-web")]
    public void Every_service_drops_all_capabilities_and_blocks_privilege_gain(string service)
    {
        var code = Code(service);
        Assert.Contains("ALL", ListItems(code, "cap_drop"));
        Assert.Contains("no-new-privileges:true", ListItems(code, "security_opt"));
        Assert.DoesNotContain("privileged: true", code.Select(l => l.Trim()));
        Assert.DoesNotContain(code, l => l.Trim() == "network_mode: host" || l.Trim() == "pid: host");
    }

    [Theory]
    [InlineData("caddy")]
    [InlineData("api")]
    [InlineData("postgres")]
    [InlineData("minio")]
    [InlineData("minio-kms-perms")]
    [InlineData("minio-kms-init")]
    [InlineData("redis")]
    [InlineData("prometheus")]
    [InlineData("postgres_exporter")]
    [InlineData("grafana")]
    [InlineData("glitchtip-postgres")]
    [InlineData("glitchtip-redis")]
    [InlineData("glitchtip-migrate")]
    [InlineData("glitchtip-web")]
    public void Cap_add_only_contains_minimal_verified_capabilities(string service)
    {
        foreach (var cap in ListItems(Code(service), "cap_add"))
            Assert.True(AllowedAddedCapabilities.Contains(cap), $"{service} adds unexpected capability {cap}");
    }

    [Theory]
    [InlineData("caddy", "NET_BIND_SERVICE")]
    [InlineData("postgres", "CHOWN,DAC_OVERRIDE,FOWNER,SETGID,SETUID")]
    [InlineData("glitchtip-postgres", "CHOWN,DAC_OVERRIDE,FOWNER,SETGID,SETUID")]
    [InlineData("minio-kms-perms", "CHOWN,FOWNER")]
    [InlineData("minio-kms-init", "CHOWN,FOWNER")]
    public void Services_that_need_capabilities_add_exactly_the_minimal_set(string service, string expected)
    {
        var caps = ListItems(Code(service), "cap_add").OrderBy(c => c, StringComparer.Ordinal);
        Assert.Equal(expected.Split(',').OrderBy(c => c, StringComparer.Ordinal), caps);
    }

    [Theory]
    [InlineData("api")]
    [InlineData("minio")]
    [InlineData("redis")]
    [InlineData("prometheus")]
    [InlineData("postgres_exporter")]
    [InlineData("grafana")]
    [InlineData("glitchtip-redis")]
    [InlineData("glitchtip-migrate")]
    [InlineData("glitchtip-web")]
    public void Unprivileged_services_add_no_capabilities(string service)
    {
        Assert.Empty(ListItems(Code(service), "cap_add"));
    }

    [Theory]
    [InlineData("redis")]
    [InlineData("glitchtip-redis")]
    public void Redis_services_run_as_the_redis_user(string service)
    {
        Assert.Equal("redis", Scalar(Code(service), "user"));
    }

    // ================================================================ read-only root filesystem

    [Theory]
    [InlineData("caddy")]
    [InlineData("api")]
    [InlineData("postgres")]
    [InlineData("minio")]
    [InlineData("minio-kms-perms")]
    [InlineData("minio-kms-init")]
    [InlineData("redis")]
    [InlineData("prometheus")]
    [InlineData("postgres_exporter")]
    [InlineData("grafana")]
    [InlineData("glitchtip-postgres")]
    [InlineData("glitchtip-redis")]
    [InlineData("glitchtip-migrate")]
    [InlineData("glitchtip-web")]
    public void Every_service_has_read_only_rootfs_with_hardened_tmp(string service)
    {
        var code = Code(service);
        Assert.Equal("true", Scalar(code, "read_only"));
        var tmpfs = ListItems(code, "tmpfs");
        var tmp = tmpfs.SingleOrDefault(t => t.StartsWith("/tmp:", StringComparison.Ordinal));
        Assert.False(tmp is null, $"{service} has no /tmp tmpfs");
        Assert.Contains("noexec", tmp);
        Assert.Contains("nosuid", tmp);
        foreach (var mount in tmpfs)
        {
            Assert.Contains("noexec", mount);
            Assert.Contains("nosuid", mount);
        }
    }

    [Theory]
    [InlineData("postgres")]
    [InlineData("glitchtip-postgres")]
    public void Postgres_services_get_runtime_socket_tmpfs(string service)
    {
        Assert.Contains(ListItems(Code(service), "tmpfs"), t => t.StartsWith("/var/run/postgresql:", StringComparison.Ordinal));
    }

    [Fact]
    public void Rustfs_gets_logs_tmpfs_and_keeps_tmp_for_backup_restore_staging()
    {
        var tmpfs = ListItems(Code("minio"), "tmpfs");
        Assert.Contains(tmpfs, t => t.StartsWith("/logs:", StringComparison.Ordinal));
        Assert.Contains(tmpfs, t => t.StartsWith("/tmp:", StringComparison.Ordinal));
    }

    // ================================================================ networks

    [Fact]
    public void Internal_network_blocks_outbound_internet_and_edge_network_allows_it()
    {
        var networks = TopLevel("networks");
        var internalNet = Block(networks, "  gdot-internal:");
        var edgeNet = Block(networks, "  gdot-edge:");
        Assert.Contains("    internal: true", internalNet);
        Assert.DoesNotContain("    internal: true", edgeNet);
    }

    [Theory]
    [InlineData("postgres")]
    [InlineData("minio")]
    [InlineData("minio-kms-perms")]
    [InlineData("minio-kms-init")]
    [InlineData("redis")]
    [InlineData("postgres_exporter")]
    [InlineData("glitchtip-postgres")]
    [InlineData("glitchtip-redis")]
    [InlineData("glitchtip-migrate")]
    public void Storage_and_internal_services_attach_only_to_gdot_internal(string service)
    {
        var nets = NetworkNames(Code(service));
        Assert.Equal(["gdot-internal"], nets);
        Assert.DoesNotContain(Code(service), l => l.Trim() == "ports:");
    }

    [Theory]
    [InlineData("caddy")]
    [InlineData("api")]
    [InlineData("prometheus")]
    [InlineData("grafana")]
    [InlineData("glitchtip-web")]
    public void Edge_services_attach_to_gdot_edge_and_gdot_internal(string service)
    {
        var nets = NetworkNames(Code(service));
        Assert.Contains("gdot-edge", nets);
        Assert.Contains("gdot-internal", nets);
        Assert.Equal(2, nets.Count);
    }

    [Fact]
    public void Every_service_with_published_ports_is_on_the_non_internal_edge_network()
    {
        foreach (var service in AllServices)
        {
            var code = Code(service);
            if (code.Any(l => l == "    ports:"))
                Assert.Contains("gdot-edge", NetworkNames(code));
        }
        Assert.Equal(InternalOnlyServices.Length + EdgeServices.Length, AllServices.Length);
    }

    // ================================================================ glitchtip-redis auth

    [Fact]
    public void Glitchtip_redis_requires_a_fail_fast_password()
    {
        var code = Code("glitchtip-redis");
        var command = ListItems(code, "command");
        var idx = command.IndexOf("--requirepass");
        Assert.True(idx >= 0, "glitchtip-redis command lacks --requirepass");
        Assert.True(idx + 1 < command.Count);
        Assert.Matches(@"^\${GLITCHTIP_REDIS_PASSWORD:?[^}]+}$", command[idx + 1]);
    }

    [Fact]
    public void Glitchtip_redis_healthcheck_authenticates()
    {
        var health = Block(Code("glitchtip-redis"), "    healthcheck:");
        var test = health.Single(l => l.TrimStart().StartsWith("test:", StringComparison.Ordinal));
        Assert.Contains(@"REDISCLI_AUTH=${GLITCHTIP_REDIS_PASSWORD}", test);
        Assert.Contains("redis-cli ping", test);
        Assert.DoesNotContain("\"CMD\", \"redis-cli\", \"ping\"", test);
    }

    [Theory]
    [InlineData("glitchtip-migrate")]
    [InlineData("glitchtip-web")]
    public void Glitchtip_services_connect_to_redis_with_credentials(string service)
    {
        var body = string.Join("\n", Code(service));
        Assert.DoesNotContain("redis://glitchtip-redis:6379", body);
        Assert.Matches(@"VALKEY_URL: ""redis://:\${GLITCHTIP_REDIS_PASSWORD:?[^}]+}@glitchtip-redis:6379/0""", body);
    }

    // ================================================================ GLITCHTIP_DOMAIN

    [Fact]
    public void Glitchtip_domain_is_a_bare_hostname_with_one_default()
    {
        var caddy = Code("caddy").Single(l => l.TrimStart().StartsWith("GLITCHTIP_DOMAIN:", StringComparison.Ordinal)).Trim();
        Assert.Equal(@"GLITCHTIP_DOMAIN: ${GLITCHTIP_DOMAIN:-crash.example.com}", caddy);

        foreach (var service in new[] { "glitchtip-migrate", "glitchtip-web" })
        {
            var line = Code(service).Single(l => l.TrimStart().StartsWith("GLITCHTIP_DOMAIN:", StringComparison.Ordinal)).Trim();
            Assert.Equal(@"GLITCHTIP_DOMAIN: ""https://${GLITCHTIP_DOMAIN:-crash.example.com}""", line);
        }

        var compose = Compose();
        Assert.DoesNotContain("crash.localhost", compose);
        Assert.DoesNotContain(@"${GLITCHTIP_DOMAIN:-https://", compose);
    }

    // ================================================================ docs / env example

    [Fact]
    public void Operations_guide_documents_networks_and_glitchtip_redis_password()
    {
        var ops = File.ReadAllText(Path.Combine(RepoRoot(), "docs", "OPERATIONS.md"));
        Assert.Contains("gdot-edge", ops);
        Assert.Contains("GLITCHTIP_REDIS_PASSWORD", ops);
    }

    [Fact]
    public void Env_example_when_present_documents_new_glitchtip_settings()
    {
        // deploy/.env.prod.example is gitignored, so it may be absent in a fresh checkout.
        var path = Path.Combine(RepoRoot(), "deploy", ".env.prod.example");
        if (!File.Exists(path)) return;
        var lines = File.ReadAllText(path).Replace("\r\n", "\n").Split('\n').Select(l => l.Trim()).ToList();
        Assert.Contains(lines, l => l.StartsWith("GLITCHTIP_REDIS_PASSWORD=", StringComparison.Ordinal));
        var domain = lines.SingleOrDefault(l => l.StartsWith("GLITCHTIP_DOMAIN=", StringComparison.Ordinal));
        Assert.False(domain is null, "GLITCHTIP_DOMAIN missing from deploy/.env.prod.example");
        Assert.DoesNotContain("://", domain);
    }
}
