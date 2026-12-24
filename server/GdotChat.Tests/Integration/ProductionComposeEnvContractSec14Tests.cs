using System.Collections;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using GdotChat.Api.Observability;
using GdotChat.Api.Security;
using GdotChat.Application.Options;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-14: production Compose env-var contract. deploy/docker-compose.prod.yml used to pass the KT and
/// Sealed Sender signing keys under names the API never reads (Kt__SigningKeyBase64 /
/// SealedSender__SigningKeyBase64), so the fail-closed Production resolvers crash-looped the api container.
/// These tests parse the api service's environment block and verify:
///  1. every required secret is passed with a fail-fast Compose guard (dollar-brace VAR:?message) and the
///     legacy broken names are gone;
///  2. every Section__Property key maps to a configuration key the API actually binds;
///  3. the real Production resolvers (KT, Sealed Sender cert, JWT) succeed with the Compose mapping and
///     still fail closed when their key is missing or empty.
/// Everything is read from the committed Compose file and fresh in-memory throwaway keys; no .env file is
/// ever read and no test depends on other tests' data.
/// </summary>
public class ProductionComposeEnvContractSec14Tests
{
    private const string ComposeRelativePath = "deploy/docker-compose.prod.yml";

    private static readonly string[] LegacyBrokenNames = ["Kt__SigningKeyBase64", "SealedSender__SigningKeyBase64"];

    // ---------------------------------------------------------------- repo / YAML helpers

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "server", "GdotChat.Api", "appsettings.json")))
                return dir.FullName;
            if (File.Exists(Path.Combine(dir.FullName, "GdotChat.Api", "appsettings.json")))
                return dir.Parent!.FullName;
            dir = dir.Parent;
        }
        throw new InvalidOperationException("Could not locate repo root from " + AppContext.BaseDirectory);
    }

    private static string ReadCompose() =>
        File.ReadAllText(Path.Combine(FindRepoRoot(), ComposeRelativePath));

    /// <summary>Returns the YAML block of a top-level compose service (two-space indented key).</summary>
    private static string ComposeServiceBlock(string compose, string service)
    {
        var lines = compose.Replace("\r\n", "\n").Split('\n');
        var start = Array.FindIndex(lines, l => l == $"  {service}:");
        Assert.True(start >= 0, $"service {service} not found");
        var end = start + 1;
        while (end < lines.Length)
        {
            var l = lines[end];
            if (l.Length > 0 && !char.IsWhiteSpace(l[0])) break;
            if (l.StartsWith("  ", StringComparison.Ordinal) && l.Length > 2 && l[2] != ' ' && l[2] != '#' && l.TrimEnd().EndsWith(':')) break;
            end++;
        }
        return string.Join('\n', lines[start..end]);
    }

    /// <summary>Parses the mapping-style <c>environment:</c> block of the api service, preserving order.</summary>
    private static List<KeyValuePair<string, string>> ParseApiEnvironment(string compose)
    {
        var block = ComposeServiceBlock(compose, "api").Split('\n');
        var envStart = Array.FindIndex(block, l => l == "    environment:");
        Assert.True(envStart >= 0, "api.environment (mapping style) not found");
        var result = new List<KeyValuePair<string, string>>();
        for (var i = envStart + 1; i < block.Length; i++)
        {
            var line = block[i];
            if (line.Trim().Length == 0 || line.TrimStart().StartsWith('#')) continue;
            var indent = line.Length - line.TrimStart().Length;
            if (indent <= 4) break; // next api key
            Assert.False(line.TrimStart().StartsWith("- ", StringComparison.Ordinal), "list-style environment is not supported by this contract test");
            Assert.True(indent == 6, $"unexpected indentation in api.environment: '{line}'");
            var m = Regex.Match(line.Trim(), @"^(?<k>[A-Za-z_][A-Za-z0-9_]*):\s*(?<v>.*)$");
            Assert.True(m.Success, $"cannot parse api.environment line: '{line}'");
            var value = m.Groups["v"].Value.Trim();
            if (value.Length >= 2 && ((value[0] == '"' && value[^1] == '"') || (value[0] == '\'' && value[^1] == '\'')))
                value = value[1..^1];
            Assert.DoesNotContain(result, kv => kv.Key == m.Groups["k"].Value);
            result.Add(new KeyValuePair<string, string>(m.Groups["k"].Value, value));
        }
        Assert.NotEmpty(result);
        return result;
    }

    private static List<KeyValuePair<string, string>> ApiEnvironment() => ParseApiEnvironment(ReadCompose());

    private static string ValueOf(List<KeyValuePair<string, string>> env, string key)
    {
        var hits = env.Where(kv => kv.Key == key).ToList();
        Assert.True(hits.Count == 1, $"api.environment must define {key} exactly once (found {hits.Count})");
        return hits[0].Value;
    }

    // ---------------------------------------------------------------- 1. required keys + fail-fast guards

    [Theory]
    [InlineData("Kt__SigningKey", "KT_SIGNING_KEY_BASE64")]
    [InlineData("SealedSender__CertSigningKey", "SEALED_SENDER_SIGNING_KEY_BASE64")]
    [InlineData("Jwt__SigningKey", "JWT_SIGNING_KEY")]
    [InlineData("Minio__AccessKey", "MINIO_ROOT_USER")]
    [InlineData("Minio__SecretKey", "MINIO_ROOT_PASSWORD")]
    public void Required_secret_is_passed_with_fail_fast_guard(string composeKey, string envVar)
    {
        var value = ValueOf(ApiEnvironment(), composeKey);
        Assert.Matches(new Regex(@"^\$\{" + Regex.Escape(envVar) + @":\?[^}]+\}$"), value);
        Assert.DoesNotContain(":-", value);
    }

    [Fact]
    public void Connection_string_requires_postgres_password_with_fail_fast_guard()
    {
        var value = ValueOf(ApiEnvironment(), "ConnectionStrings__Default");
        Assert.Matches(@"\$\{POSTGRES_PASSWORD:\?[^}]+\}", value);
        Assert.DoesNotMatch(@"\$\{POSTGRES_PASSWORD:-", value);
    }

    [Fact]
    public void Legacy_broken_signing_key_names_are_absent()
    {
        var env = ApiEnvironment();
        foreach (var legacy in LegacyBrokenNames)
            Assert.DoesNotContain(env, kv => kv.Key == legacy);
        Assert.DoesNotContain("SigningKeyBase64", ReadCompose());
    }

    [Fact]
    public void Api_runs_in_production_environment()
    {
        Assert.Equal("Production", ValueOf(ApiEnvironment(), "ASPNETCORE_ENVIRONMENT"));
    }

    // ---------------------------------------------------------------- 2. Compose -> C# configuration contract

    /// <summary>Configuration keys read directly by Program.cs / infrastructure rather than via an Options class.</summary>
    private static readonly HashSet<string> DirectlyReadKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "Logging:JsonConsole",        // Program.cs: builder.Configuration.GetValue<bool>("Logging:JsonConsole")
        "Database:MigrateOnStartup",  // Program.cs: app.Configuration.GetValue<bool?>("Database:MigrateOnStartup")
        "Cors:AllowedOrigins",        // Program.cs: GetSection("Cors:AllowedOrigins").Get<string[]>()
    };

    private static Dictionary<string, Type> OptionsSections()
    {
        var map = new Dictionary<string, Type>(StringComparer.OrdinalIgnoreCase);
        var assemblies = new[] { typeof(JwtOptions).Assembly, typeof(ObservabilityOptions).Assembly };
        foreach (var type in assemblies.SelectMany(a => a.GetTypes()))
        {
            if (!type.IsClass || !type.Name.EndsWith("Options", StringComparison.Ordinal)) continue;
            var section = type.GetField("SectionName", BindingFlags.Public | BindingFlags.Static);
            if (section?.GetValue(null) is string name && name.Length > 0)
                map[name] = type;
        }
        return map;
    }

    private static bool IsCollection(Type t) =>
        t != typeof(string) && typeof(IEnumerable).IsAssignableFrom(t);

    private static Type ElementType(Type t)
    {
        if (t.IsArray) return t.GetElementType()!;
        var enumerable = t.GetInterfaces().Concat([t])
            .FirstOrDefault(i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(IEnumerable<>));
        return enumerable?.GetGenericArguments()[0] ?? typeof(object);
    }

    /// <summary>Returns null when the env key maps to a bound configuration key, otherwise the reason.</summary>
    private static string? ContractViolation(string envKey, Dictionary<string, Type> sections)
    {
        if (envKey.StartsWith("ASPNETCORE_", StringComparison.Ordinal)) return null; // host settings
        if (envKey.StartsWith("ConnectionStrings__", StringComparison.Ordinal))
            return envKey == "ConnectionStrings__Default" ? null : $"unknown connection string '{envKey}'";

        var parts = envKey.Split("__");
        if (parts.Length < 2) return $"'{envKey}' is not a Section__Property configuration key";
        if (!sections.TryGetValue(parts[0], out var current) && !DirectlyReadKeys.Contains(parts[0] + ":" + parts[1]))
            return $"section '{parts[0]}' is not bound by GdotChat.Api";

        for (var i = 1; i < parts.Length; i++)
        {
            var segment = parts[i];
            var path = parts[0] + ":" + string.Join(':', parts[1..(i + 1)]);
            var pathWithoutIndex = string.Join(':', path.Split(':').Where(p => !int.TryParse(p, out _)));

            if (int.TryParse(segment, out _))
            {
                // Array index: the previous segment must be a collection.
                continue;
            }

            if (DirectlyReadKeys.Contains(pathWithoutIndex))
            {
                current = typeof(string);
                continue;
            }

            if (current is null) return $"'{envKey}' has no bound parent for '{segment}'";
            if (IsCollection(current)) current = ElementType(current);

            var prop = current.GetProperties(BindingFlags.Public | BindingFlags.Instance)
                .FirstOrDefault(p => string.Equals(p.Name, segment, StringComparison.OrdinalIgnoreCase));
            if (prop is null)
                return $"'{segment}' is not a property of {current.Name} (env key {envKey})";
            current = prop.PropertyType;
        }
        return null;
    }

    [Fact]
    public void Every_api_environment_key_maps_to_a_real_configuration_binding()
    {
        var sections = OptionsSections();
        Assert.Contains("Kt", sections.Keys);
        Assert.Contains("SealedSender", sections.Keys);
        Assert.Contains("Observability", sections.Keys);

        var violations = ApiEnvironment()
            .Select(kv => ContractViolation(kv.Key, sections))
            .Where(v => v is not null)
            .ToList();
        Assert.True(violations.Count == 0, string.Join("; ", violations));
    }

    [Theory]
    [InlineData("Kt__SigningKeyBase64")]
    [InlineData("SealedSender__SigningKeyBase64")]
    [InlineData("Jwt__Signingkey_Typo")]
    [InlineData("Minio__AccesKey")]
    [InlineData("Unknown__Setting")]
    [InlineData("ReverseProxy__KnownNetwork__0")]
    public void Contract_check_rejects_unknown_or_misspelled_keys(string badKey)
    {
        Assert.NotNull(ContractViolation(badKey, OptionsSections()));
    }

    [Theory]
    [InlineData("Kt__SigningKey")]
    [InlineData("SealedSender__CertSigningKey")]
    [InlineData("Kt__Witnesses__0__PublicKey")]
    [InlineData("ReverseProxy__KnownNetworks__0")]
    [InlineData("Cors__AllowedOrigins__0")]
    [InlineData("Database__MigrateOnStartup")]
    [InlineData("Logging__JsonConsole")]
    public void Contract_check_accepts_known_keys(string goodKey)
    {
        Assert.Null(ContractViolation(goodKey, OptionsSections()));
    }

    // ---------------------------------------------------------------- 3. end-to-end Production resolvers

    private sealed class FakeHostEnvironment : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = Environments.Production;
        public string ApplicationName { get; set; } = "GdotChat.Api";
        public string ContentRootPath { get; set; } = AppContext.BaseDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed record ThrowawaySecrets(byte[] KtSeed, byte[] SealedSenderSeed, string JwtKey, string PostgresPassword)
    {
        public static ThrowawaySecrets Create() => new(
            RandomNumberGenerator.GetBytes(32),
            RandomNumberGenerator.GetBytes(32),
            Convert.ToBase64String(RandomNumberGenerator.GetBytes(48)),
            Convert.ToHexString(RandomNumberGenerator.GetBytes(16)));
    }

    private static readonly Regex Interpolation = new(@"\$\{(?<var>[A-Za-z_][A-Za-z0-9_]*)(?:(?<op>:?[-?+])(?<arg>[^}]*))?\}", RegexOptions.Compiled);

    /// <summary>
    /// Simulates Compose interpolation for the parsed api.environment values. <paramref name="omit"/> lists
    /// deploy/.env.prod variables treated as unset; <paramref name="empty"/> lists variables set to "".
    /// </summary>
    private static IConfiguration BuildProductionConfiguration(
        List<KeyValuePair<string, string>> env,
        ThrowawaySecrets secrets,
        ISet<string>? omit = null,
        ISet<string>? empty = null,
        ISet<string>? dropComposeKeys = null)
    {
        var vars = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["KT_SIGNING_KEY_BASE64"] = Convert.ToBase64String(secrets.KtSeed),
            ["SEALED_SENDER_SIGNING_KEY_BASE64"] = Convert.ToBase64String(secrets.SealedSenderSeed),
            ["JWT_SIGNING_KEY"] = secrets.JwtKey,
            ["POSTGRES_PASSWORD"] = secrets.PostgresPassword,
            ["MINIO_ROOT_USER"] = "sec14-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(4)),
            ["MINIO_ROOT_PASSWORD"] = Convert.ToBase64String(RandomNumberGenerator.GetBytes(24)),
        };

        var values = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        foreach (var (key, raw) in env)
        {
            if (dropComposeKeys?.Contains(key) == true) continue;
            var resolved = Interpolation.Replace(raw, match =>
            {
                var name = match.Groups["var"].Value;
                var op = match.Groups["op"].Value;
                var hasValue = vars.TryGetValue(name, out var v) && omit?.Contains(name) != true;
                if (hasValue && empty?.Contains(name) == true) v = "";
                var isEmpty = !hasValue || v!.Length == 0;
                if (op is ":?" or "?")
                {
                    if (op == ":?" ? isEmpty : !hasValue)
                        throw new InvalidOperationException($"required variable {name} is missing");
                    return hasValue ? v! : "";
                }
                if (op is ":-" or "-")
                    return (op == ":-" ? isEmpty : !hasValue) ? match.Groups["arg"].Value : v!;
                return hasValue ? v! : "";
            });
            values[key.Replace("__", ":")] = resolved;
        }

        return new ConfigurationBuilder().AddInMemoryCollection(values).Build();
    }

    private static KtSigningKeyResolution ResolveKt(IConfiguration config, IHostEnvironment env) =>
        KtSigningKeyResolver.Resolve(
            env,
            config[$"{KtOptions.SectionName}:SigningKey"],
            config[$"{KtOptions.SectionName}:DevelopmentKeyFile"]);

    private static SenderCertSigningKeyResolver.Result ResolveSealedSender(IConfiguration config, IHostEnvironment env) =>
        SenderCertSigningKeyResolver.Resolve(
            env,
            config[$"{SealedSenderOptions.SectionName}:CertSigningKey"],
            config[$"{SealedSenderOptions.SectionName}:DevelopmentKeyFile"]);

    private static JwtSigningKeyResolution ResolveJwt(IConfiguration config, IHostEnvironment env)
    {
        var jwt = config.GetSection(JwtOptions.SectionName).Get<JwtOptions>() ?? new JwtOptions();
        return JwtSigningKeyResolver.Resolve(env, jwt.SigningKey, BindAddresses.FromConfiguration(config), config["Jwt:DevelopmentKeyFile"]);
    }

    [Fact]
    public void Production_resolvers_succeed_with_the_compose_mapping()
    {
        var secrets = ThrowawaySecrets.Create();
        var config = BuildProductionConfiguration(ApiEnvironment(), secrets);
        var env = new FakeHostEnvironment();

        var kt = ResolveKt(config, env);
        Assert.Equal(secrets.KtSeed, kt.Seed);
        Assert.Equal(KtSigningKeySource.Configured, kt.Source);

        var sealedSender = ResolveSealedSender(config, env);
        Assert.Equal(secrets.SealedSenderSeed, sealedSender.Seed);
        Assert.Equal("config", sealedSender.Source);

        var jwt = ResolveJwt(config, env);
        Assert.Equal(secrets.JwtKey, jwt.Key);
        Assert.Equal(JwtSigningKeySource.Configured, jwt.Source);

        Assert.Contains(secrets.PostgresPassword, config.GetConnectionString("Default"));
    }

    public static TheoryData<string, string> MissingSecretCases() => new()
    {
        { "Kt__SigningKey", "KT_SIGNING_KEY_BASE64" },
        { "SealedSender__CertSigningKey", "SEALED_SENDER_SIGNING_KEY_BASE64" },
        { "Jwt__SigningKey", "JWT_SIGNING_KEY" },
    };

    [Theory]
    [MemberData(nameof(MissingSecretCases))]
    public void Compose_interpolation_fails_fast_when_required_secret_is_unset(string _, string envVar)
    {
        var ex = Assert.Throws<InvalidOperationException>(() =>
            BuildProductionConfiguration(ApiEnvironment(), ThrowawaySecrets.Create(), omit: new HashSet<string> { envVar }));
        Assert.Contains(envVar, ex.Message);
    }

    [Theory]
    [InlineData("Kt__SigningKey")]
    [InlineData("SealedSender__CertSigningKey")]
    [InlineData("Jwt__SigningKey")]
    public void Production_resolver_fails_closed_when_its_compose_key_is_absent(string composeKey)
    {
        var config = BuildProductionConfiguration(ApiEnvironment(), ThrowawaySecrets.Create(), dropComposeKeys: new HashSet<string> { composeKey });
        var env = new FakeHostEnvironment();
        AssertResolverFailsClosed(composeKey, config, env);
    }

    [Theory]
    [InlineData("Kt__SigningKey", "KT_SIGNING_KEY_BASE64")]
    [InlineData("SealedSender__CertSigningKey", "SEALED_SENDER_SIGNING_KEY_BASE64")]
    [InlineData("Jwt__SigningKey", "JWT_SIGNING_KEY")]
    public void Production_resolver_fails_closed_when_secret_is_empty(string composeKey, string envVar)
    {
        // Bypass the Compose guard by substituting an empty value directly, to prove the server itself
        // still refuses to start (defence in depth).
        var env = ApiEnvironment();
        var patched = env.Select(kv => kv.Key == composeKey ? new KeyValuePair<string, string>(kv.Key, "") : kv).ToList();
        var config = BuildProductionConfiguration(patched, ThrowawaySecrets.Create());
        Assert.True(string.IsNullOrEmpty(config[composeKey.Replace("__", ":")]));
        _ = envVar;
        AssertResolverFailsClosed(composeKey, config, new FakeHostEnvironment());
    }

    [Fact]
    public void Legacy_broken_names_would_leave_production_resolvers_without_keys()
    {
        // Reproduces the SEC-14 bug shape: keys delivered under the old names never reach the resolvers.
        var env = ApiEnvironment()
            .Select(kv => kv.Key switch
            {
                "Kt__SigningKey" => new KeyValuePair<string, string>(LegacyBrokenNames[0], kv.Value),
                "SealedSender__CertSigningKey" => new KeyValuePair<string, string>(LegacyBrokenNames[1], kv.Value),
                _ => kv,
            })
            .ToList();
        var config = BuildProductionConfiguration(env, ThrowawaySecrets.Create());
        var host = new FakeHostEnvironment();
        Assert.Throws<InvalidOperationException>(() => ResolveKt(config, host));
        Assert.Throws<InvalidOperationException>(() => ResolveSealedSender(config, host));
    }

    private static void AssertResolverFailsClosed(string composeKey, IConfiguration config, IHostEnvironment env)
    {
        switch (composeKey)
        {
            case "Kt__SigningKey":
                Assert.Throws<InvalidOperationException>(() => ResolveKt(config, env));
                break;
            case "SealedSender__CertSigningKey":
                Assert.Throws<InvalidOperationException>(() => ResolveSealedSender(config, env));
                break;
            case "Jwt__SigningKey":
                Assert.Throws<InvalidOperationException>(() => ResolveJwt(config, env));
                break;
            default:
                throw new ArgumentOutOfRangeException(nameof(composeKey));
        }
    }
}
