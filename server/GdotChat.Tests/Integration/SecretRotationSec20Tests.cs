using System.Diagnostics;
using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using GdotChat.Api.Security;
using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Security;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-20: secret rotation hardening.
///  - Zero-downtime dual-key JWT: tokens signed with the previous key stay valid while
///    Jwt:PreviousSigningKey is configured; new tokens are signed with the primary key; once the
///    previous key is dropped, old tokens are rejected. Weak / placeholder previous keys fail fast.
///  - RefreshSuccessorProtector decrypts payloads protected with the previous key during the grace window.
///  - Compose wires Jwt__PreviousSigningKey on api.
///  - rotate-passwords.sh never puts secrets in argv, supports every target, and rewrites .env atomically (0600).
/// Every test creates its own keys, users, and throwaway env files.
/// </summary>
[Collection("Integration")]
public sealed class SecretRotationSec20Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public SecretRotationSec20Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    private const string FactorySigningKey = "testing-signing-key-min-32-characters-long!!";

    private static string NewKey() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(48));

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

    private WebApplicationFactory<Program> HostWithKeys(string signingKey, string? previousKey) =>
        _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Jwt:SigningKey", signingKey);
            builder.UseSetting("Jwt:PreviousSigningKey", previousKey ?? "");
        });

    private static HttpClient ClientFor(WebApplicationFactory<Program> host, bool versionHeader = true)
    {
        var client = host.CreateClient();
        if (versionHeader)
            client.DefaultRequestHeaders.Add(GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName,
                GdotChatWebApplicationFactory.CurrentClientVersion);
        return client;
    }

    private static async Task<HttpStatusCode> GetDevicesMe(HttpClient client, string token)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, "/v1/devices/me");
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        req.Headers.TryAddWithoutValidation(GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName, GdotChatWebApplicationFactory.CurrentClientVersion);
        using var res = await client.SendAsync(req);
        return res.StatusCode;
    }

    private static Task<HttpResponseMessage> PostRefreshAsync(HttpClient client, string refreshToken)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/v1/auth/refresh") { Content = JsonContent.Create(new RefreshRequest(refreshToken)) };
        req.Headers.TryAddWithoutValidation(GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName, GdotChatWebApplicationFactory.CurrentClientVersion);
        return client.SendAsync(req);
    }

    private static string? SignatureCheck(string token, string key)
    {
        try
        {
            new JwtSecurityTokenHandler().ValidateToken(token, new TokenValidationParameters
            {
                ValidateIssuer = false,
                ValidateAudience = false,
                ValidateLifetime = false,
                IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(key)),
            }, out _);
            return null;
        }
        catch (Exception ex)
        {
            return ex.GetType().Name;
        }
    }

    // ================================================================ dual-key JWT over HTTP

    [Fact]
    public async Task Http_TokenSignedWithPreviousKey_IsAcceptedDuringGrace_AndRejectedAfterDrop()
    {
        var keyA = FactorySigningKey;
        var keyB = NewKey();

        // Before rotation: the shared test host signs with its fixed key (key A).
        var clientA = _factory.CreateClient();
        var auth = await clientA.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));
        Assert.Null(SignatureCheck(auth.AccessToken, keyA));
        Assert.Equal(HttpStatusCode.OK, await GetDevicesMe(clientA, auth.AccessToken));

        // Grace window: primary B, previous A.
        using var hostGrace = HostWithKeys(keyB, keyA);
        using var clientGrace = ClientFor(hostGrace);
        Assert.Equal(HttpStatusCode.OK, await GetDevicesMe(clientGrace, auth.AccessToken));

        // A token issued during the grace window is signed with the new primary key B.
        var refreshed = await PostRefreshAsync(clientGrace, auth.RefreshToken);
        Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
        var rotated = (await refreshed.Content.ReadFromJsonAsync<AuthResultDto>())!;
        Assert.Null(SignatureCheck(rotated.AccessToken, keyB));
        Assert.NotNull(SignatureCheck(rotated.AccessToken, keyA));
        Assert.Equal(HttpStatusCode.OK, await GetDevicesMe(clientGrace, rotated.AccessToken));

        // JwtTokenService.ValidateAccessToken also accepts the old key during grace.
        await using (var scope = hostGrace.Services.CreateAsyncScope())
        {
            var jwt = scope.ServiceProvider.GetRequiredService<IJwtTokenService>();
            Assert.NotNull(jwt.ValidateAccessToken(auth.AccessToken));
            Assert.NotNull(jwt.ValidateAccessToken(rotated.AccessToken));
        }

        // After dropping the previous key: key-A token is rejected, key-B token still works.
        using var hostAfter = HostWithKeys(keyB, null);
        using var clientAfter = ClientFor(hostAfter);
        Assert.Equal(HttpStatusCode.Unauthorized, await GetDevicesMe(clientAfter, auth.AccessToken));
        Assert.Equal(HttpStatusCode.OK, await GetDevicesMe(clientAfter, rotated.AccessToken));
        await using (var scope = hostAfter.Services.CreateAsyncScope())
        {
            var jwt = scope.ServiceProvider.GetRequiredService<IJwtTokenService>();
            Assert.ThrowsAny<SecurityTokenException>(() => jwt.ValidateAccessToken(auth.AccessToken));
            Assert.NotNull(jwt.ValidateAccessToken(rotated.AccessToken));
        }
    }

    [Fact]
    public async Task Http_RefreshSuccessorProtectedBeforeRotation_StillWorksDuringGrace()
    {
        var keyA = FactorySigningKey;
        var keyB = NewKey();

        var clientA = _factory.CreateClient();
        var auth = await clientA.RegisterAsync(TestData.CreateRegisterRequest(oneTimePreKeyCount: 2));

        // Rotate the refresh token on host A so its successor payload is protected with key A.
        var first = await PostRefreshAsync(clientA, auth.RefreshToken);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        var successor = (await first.Content.ReadFromJsonAsync<AuthResultDto>())!;

        // Replay within the reuse grace window on the rotated host: the stored successor is unprotected
        // with the previous key and returned.
        using var hostGrace = HostWithKeys(keyB, keyA);
        using var clientGrace = ClientFor(hostGrace);
        var replay = await PostRefreshAsync(clientGrace, auth.RefreshToken);
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        var replayed = (await replay.Content.ReadFromJsonAsync<AuthResultDto>())!;
        Assert.Equal(successor.RefreshToken, replayed.RefreshToken);
        Assert.Equal(HttpStatusCode.OK, await GetDevicesMe(clientGrace, replayed.AccessToken));
    }

    [Fact]
    public async Task Http_HostWithWeakPreviousKey_FailsFast()
    {
        using var host = HostWithKeys(NewKey(), "too-short-" + Guid.NewGuid().ToString("N")[..4]);
        var ex = Assert.ThrowsAny<Exception>(() => host.CreateClient());
        Assert.Contains("PreviousSigningKey", FlattenMessages(ex));
    }

    private static string FlattenMessages(Exception ex)
    {
        var sb = new StringBuilder();
        for (Exception? e = ex; e is not null; e = e.InnerException)
            sb.Append(e.Message).Append('\n');
        if (ex is AggregateException agg)
            foreach (var inner in agg.InnerExceptions)
                sb.Append(FlattenMessages(inner));
        return sb.ToString();
    }

    // ================================================================ previous key validation rules

    private sealed class FakeEnv(string name) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = name;
        public string ApplicationName { get; set; } = "GdotChat.Tests";
        public string ContentRootPath { get; set; } = AppContext.BaseDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public void ResolvePrevious_UnsetOrBlank_IsIgnored(string? value)
    {
        Assert.Null(JwtSigningKeyResolver.ResolvePrevious(new FakeEnv("Production"), value));
    }

    [Fact]
    public void ResolvePrevious_StrongKey_IsAccepted_AndTrimmed()
    {
        var key = NewKey();
        Assert.Equal(key, JwtSigningKeyResolver.ResolvePrevious(new FakeEnv("Production"), "  " + key + " "));
    }

    [Theory]
    [InlineData("Production")]
    [InlineData("Development")]
    [InlineData("Testing")]
    public void ResolvePrevious_TooShort_FailsFast(string env)
    {
        var weak = "short-" + Guid.NewGuid().ToString("N")[..8];
        var ex = Assert.Throws<InvalidOperationException>(() =>
            JwtSigningKeyResolver.ResolvePrevious(new FakeEnv(env), weak));
        Assert.Contains("PreviousSigningKey", ex.Message);
    }

    [Fact]
    public void ResolvePrevious_Placeholder_FailsFastInProduction_Only()
    {
        var placeholder = "CHANGE_ME_" + Guid.NewGuid().ToString("N") + "_PREVIOUS_JWT_KEY";
        Assert.Throws<InvalidOperationException>(() =>
            JwtSigningKeyResolver.ResolvePrevious(new FakeEnv("Production"), placeholder));
        Assert.Equal(placeholder, JwtSigningKeyResolver.ResolvePrevious(new FakeEnv("Development"), placeholder));
    }

    // ================================================================ JwtTokenService unit

    [Fact]
    public void JwtTokenService_SignsWithPrimary_ValidatesBoth_DuringGrace()
    {
        var keyA = NewKey();
        var keyB = NewKey();
        var user = new GdotChat.Domain.Entities.User { Id = Guid.NewGuid() };
        var device = new GdotChat.Domain.Entities.Device { Id = Guid.NewGuid(), UserId = user.Id };

        var oldService = new JwtTokenService(Options.Create(new JwtOptions { SigningKey = keyA }));
        var oldToken = oldService.CreateAccessToken(user, device);
        var oldNotify = oldService.CreateNotifyToken(user, device);

        var grace = new JwtTokenService(Options.Create(new JwtOptions { SigningKey = keyB, PreviousSigningKey = keyA }));
        Assert.NotNull(grace.ValidateAccessToken(oldToken));
        Assert.NotNull(grace.ValidateAccessToken(oldNotify));
        var newToken = grace.CreateAccessToken(user, device);
        Assert.Null(SignatureCheck(newToken, keyB));
        Assert.NotNull(SignatureCheck(newToken, keyA));

        var after = new JwtTokenService(Options.Create(new JwtOptions { SigningKey = keyB, PreviousSigningKey = "" }));
        Assert.ThrowsAny<SecurityTokenException>(() => after.ValidateAccessToken(oldToken));
        Assert.NotNull(after.ValidateAccessToken(newToken));

        var unrelated = new JwtTokenService(Options.Create(new JwtOptions { SigningKey = keyB, PreviousSigningKey = NewKey() }));
        Assert.ThrowsAny<SecurityTokenException>(() => unrelated.ValidateAccessToken(oldToken));
    }

    // ================================================================ RefreshSuccessorProtector

    private static AuthResultDto RandomResult() => new(
        AccessToken: "access-" + Guid.NewGuid().ToString("N"),
        RefreshToken: "refresh-" + Guid.NewGuid().ToString("N"),
        UserId: Guid.NewGuid(),
        DeviceId: Guid.NewGuid(),
        AccessTokenExpiresAt: DateTimeOffset.UtcNow.AddMinutes(10));

    [Fact]
    public void RefreshSuccessorProtector_PreviousKeyPayload_DecryptsDuringGrace_FailsAfterDrop()
    {
        var keyA = NewKey();
        var keyB = NewKey();
        var dto = RandomResult();

        var before = new RefreshSuccessorProtector(Options.Create(new JwtOptions { SigningKey = keyA }));
        var cipherA = before.Protect(dto);

        var grace = new RefreshSuccessorProtector(Options.Create(new JwtOptions { SigningKey = keyB, PreviousSigningKey = keyA }));
        var round = grace.Unprotect(cipherA);
        Assert.Equal(dto.RefreshToken, round.RefreshToken);
        Assert.Equal(dto.AccessToken, round.AccessToken);

        // Newly protected payloads use key B.
        var cipherB = grace.Protect(dto);
        var after = new RefreshSuccessorProtector(Options.Create(new JwtOptions { SigningKey = keyB }));
        Assert.Equal(dto.RefreshToken, after.Unprotect(cipherB).RefreshToken);

        // Once the previous key is cleared, old payloads no longer decrypt.
        Assert.ThrowsAny<CryptographicException>(() => after.Unprotect(cipherA));

        // Blank previous key behaves like unset.
        var blank = new RefreshSuccessorProtector(Options.Create(new JwtOptions { SigningKey = keyB, PreviousSigningKey = "  " }));
        Assert.ThrowsAny<CryptographicException>(() => blank.Unprotect(cipherA));

        // A wrong previous key does not decrypt.
        var wrong = new RefreshSuccessorProtector(Options.Create(new JwtOptions { SigningKey = keyB, PreviousSigningKey = NewKey() }));
        Assert.ThrowsAny<CryptographicException>(() => wrong.Unprotect(cipherA));
    }

    // ================================================================ compose contract

    [Fact]
    public void Compose_Wires_JwtPreviousSigningKey_OnApi()
    {
        var text = File.ReadAllText(Path.Combine(RepoRoot(), "deploy", "docker-compose.prod.yml")).Replace("\r\n", "\n");
        var apiStart = text.IndexOf("\n  api:\n", StringComparison.Ordinal);
        Assert.True(apiStart >= 0, "api service missing");
        var next = Regex.Match(text[(apiStart + 6)..], @"\n  [a-z0-9_-]+:\n");
        var apiBlock = next.Success ? text.Substring(apiStart, next.Index + 6) : text[apiStart..];
        Assert.Matches(@"Jwt__PreviousSigningKey:\s*\$\{JWT_PREVIOUS_SIGNING_KEY:-\}", apiBlock);

        var example = Path.Combine(RepoRoot(), "deploy", ".env.prod.example");
        if (File.Exists(example))
            Assert.Contains("JWT_PREVIOUS_SIGNING_KEY=", File.ReadAllText(example));
    }

    // ================================================================ rotate-passwords.sh

    private static string ScriptPath => Path.Combine(RepoRoot(), "deploy", "scripts", "rotate-passwords.sh");

    private static string? FindOnPath(string exe)
    {
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var candidate = Path.Combine(dir, exe);
                if (File.Exists(candidate)) return candidate;
            }
            catch (ArgumentException) { }
        }
        return null;
    }

    private sealed record RunResult(int ExitCode, string Stdout, string Stderr);

    private static RunResult RunBash(params string[] args)
    {
        var bash = FindOnPath("bash") ?? throw new InvalidOperationException("bash not found");
        var psi = new ProcessStartInfo(bash) { RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = Process.Start(psi)!;
        var stdout = p.StandardOutput.ReadToEndAsync();
        var stderr = p.StandardError.ReadToEndAsync();
        Assert.True(p.WaitForExit(60_000), "script timed out");
        return new RunResult(p.ExitCode, stdout.Result, stderr.Result);
    }

    private sealed class TempEnv : IDisposable
    {
        public string Dir { get; } = Directory.CreateTempSubdirectory("gdot-sec20-").FullName;
        public string Path_ => Path.Combine(Dir, ".env.fixture");
        private readonly string _redisPass = "fixtureredis" + Guid.NewGuid().ToString("N");
        public string OldJwt { get; } = "old-jwt-" + Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N");

        public TempEnv()
        {
            File.WriteAllText(Path_, string.Join("\n",
                "# SEC-20 test fixture (throwaway)",
                "POSTGRES_USER=gdot",
                "POSTGRES_DB=gdotchat",
                "POSTGRES_PASSWORD=fixture-pg-" + Guid.NewGuid().ToString("N"),
                "MINIO_ROOT_PASSWORD=fixture-minio-" + Guid.NewGuid().ToString("N"),
                "REDIS_PASSWORD=" + _redisPass,
                "SIGNALR_REDIS_CONNECTION_STRING=",
                "GRAFANA_ADMIN_PASSWORD=fixture-grafana",
                "GLITCHTIP_DB_PASSWORD=fixture-gt-db",
                "GLITCHTIP_REDIS_PASSWORD=fixture-gt-redis",
                "JWT_SIGNING_KEY=" + OldJwt,
                "KT_SIGNING_KEY_BASE64=fixture-kt-untouched",
                "UNRELATED_SETTING=keep=me",
                ""));
            var lines = File.ReadAllLines(Path_).Select(l =>
                l.StartsWith("SIGNALR_REDIS_CONNECTION_STRING=", StringComparison.Ordinal)
                    ? "SIGNALR_REDIS_CONNECTION_STRING=redis:6379,password=" + _redisPass
                    : l);
            File.WriteAllLines(Path_, lines);
        }

        public Dictionary<string, string> Read() =>
            File.ReadAllLines(Path_)
                .Where(l => l.Contains('=') && !l.TrimStart().StartsWith('#'))
                .Select(l => l.Split('=', 2))
                .ToDictionary(p => p[0], p => p[1]);

        public string Get(string key) => Read()[key];

        public void Dispose()
        {
            try { Directory.Delete(Dir, recursive: true); } catch { }
        }
    }

    [Fact]
    public void Script_PassesBashSyntaxCheck()
    {
        if (FindOnPath("bash") is null) return;
        var r = RunBash("-n", ScriptPath);
        Assert.True(r.ExitCode == 0, r.Stderr);
    }

    [Fact]
    public void Script_NeverPassesSecretsOnCommandLines()
    {
        var code = string.Join("\n", File.ReadAllText(ScriptPath).Replace("\r\n", "\n").Split('\n')
            .Where(l => !l.TrimStart().StartsWith('#')));
        Assert.DoesNotContain("-c \"ALTER USER", code);
        Assert.DoesNotContain("-c 'ALTER USER", code);
        Assert.DoesNotMatch(new Regex(@"psql[^\n]*\s-c\s"), code);
        // python updater gets only file paths as argv
        Assert.DoesNotMatch(new Regex(@"python3\s+-\s+""\$ENV_FILE""\s+""\$TMP_ENV""\s+""\$"), code);
        Assert.DoesNotMatch(new Regex(@"sys\.argv\[1:[45]\]"), code);
        // psql reads SQL from stdin
        Assert.Matches(new Regex(@"psql[^\n]*-f -"), code);
        // grafana reset reads password from stdin, never as a positional argument
        Assert.Contains("--password-from-stdin", code);
        Assert.DoesNotMatch(new Regex(@"reset-admin-password\s+""?\$"), code);
        // env updates are piped in
        Assert.Contains("printf '%s' \"$ENV_UPDATES\" | python3", code);
    }

    [Theory]
    [InlineData("")]
    [InlineData("--only postgres")]
    [InlineData("--only minio")]
    [InlineData("--only redis")]
    [InlineData("--only glitchtip")]
    [InlineData("--only grafana")]
    [InlineData("--only jwt")]
    [InlineData("--only postgres,redis,jwt")]
    [InlineData("--all-service-passwords")]
    [InlineData("--drop-previous-jwt")]
    public void Script_DryRun_SucceedsForEveryTarget_AndChangesNothing(string flags)
    {
        if (FindOnPath("bash") is null || FindOnPath("python3") is null) return;
        using var env = new TempEnv();
        var before = File.ReadAllText(env.Path_);
        var args = new List<string> { ScriptPath, "--env-file", env.Path_ };
        args.AddRange(flags.Split(' ', StringSplitOptions.RemoveEmptyEntries));
        var r = RunBash(args.ToArray());
        Assert.True(r.ExitCode == 0, r.Stdout + r.Stderr);
        Assert.Contains("DRY RUN", r.Stdout);
        Assert.Equal(before, File.ReadAllText(env.Path_));
        // dry run never prints secret values
        Assert.DoesNotContain(env.OldJwt, r.Stdout + r.Stderr);
    }

    [Theory]
    [InlineData("--only", "bogus")]
    [InlineData("--only", "postgres,nope")]
    [InlineData("--only", "")]
    public void Script_UnknownOrEmptyTarget_FailsNonZero(string flag, string value)
    {
        if (FindOnPath("bash") is null) return;
        using var env = new TempEnv();
        var r = RunBash(ScriptPath, "--env-file", env.Path_, flag, value);
        Assert.NotEqual(0, r.ExitCode);
    }

    [Fact]
    public void Script_EnvOnly_DefaultRotation_UpdatesPostgresAndMinio_PreservesOthers_AndSets0600()
    {
        if (FindOnPath("bash") is null || FindOnPath("python3") is null) return;
        using var env = new TempEnv();
        var before = env.Read();
        var r = RunBash(ScriptPath, "--env-file", env.Path_, "--apply", "--update-env-only");
        Assert.True(r.ExitCode == 0, r.Stdout + r.Stderr);
        var after = env.Read();
        Assert.NotEqual(before["POSTGRES_PASSWORD"], after["POSTGRES_PASSWORD"]);
        Assert.NotEqual(before["MINIO_ROOT_PASSWORD"], after["MINIO_ROOT_PASSWORD"]);
        Assert.Matches("^[A-Za-z0-9]{36}$", after["POSTGRES_PASSWORD"]);
        foreach (var key in new[] { "REDIS_PASSWORD", "GRAFANA_ADMIN_PASSWORD", "GLITCHTIP_DB_PASSWORD", "GLITCHTIP_REDIS_PASSWORD", "JWT_SIGNING_KEY", "KT_SIGNING_KEY_BASE64", "UNRELATED_SETTING", "SIGNALR_REDIS_CONNECTION_STRING" })
            Assert.Equal(before[key], after[key]);
        Assert.Contains("# SEC-20 test fixture (throwaway)", File.ReadAllText(env.Path_));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(env.Path_));
        Assert.Empty(Directory.GetFiles(env.Dir, ".env.fixture.tmp.*"));
        Assert.DoesNotContain(after["POSTGRES_PASSWORD"], r.Stdout + r.Stderr);
    }

    [Fact]
    public void Script_EnvOnly_AllServicePasswords_RotatesRedisGlitchtipGrafana_AndSignalRPassword()
    {
        if (FindOnPath("bash") is null || FindOnPath("python3") is null) return;
        using var env = new TempEnv();
        var before = env.Read();
        var r = RunBash(ScriptPath, "--env-file", env.Path_, "--all-service-passwords", "--apply", "--update-env-only");
        Assert.True(r.ExitCode == 0, r.Stdout + r.Stderr);
        var after = env.Read();
        foreach (var key in new[] { "POSTGRES_PASSWORD", "MINIO_ROOT_PASSWORD", "REDIS_PASSWORD", "GRAFANA_ADMIN_PASSWORD", "GLITCHTIP_DB_PASSWORD", "GLITCHTIP_REDIS_PASSWORD" })
            Assert.NotEqual(before[key], after[key]);
        Assert.Matches("^[0-9a-f]{64}$", after["REDIS_PASSWORD"]);
        Assert.Matches("^[0-9a-f]{64}$", after["GLITCHTIP_REDIS_PASSWORD"]);
        Assert.Equal("redis:6379,password=" + after["REDIS_PASSWORD"], after["SIGNALR_REDIS_CONNECTION_STRING"]);
        Assert.Equal(before["JWT_SIGNING_KEY"], after["JWT_SIGNING_KEY"]);
    }

    [Fact]
    public void Script_EnvOnly_JwtRotation_ShiftsKey_ThenDropPreviousClearsIt()
    {
        if (FindOnPath("bash") is null || FindOnPath("python3") is null) return;
        using var env = new TempEnv();
        var r = RunBash(ScriptPath, "--env-file", env.Path_, "--only", "jwt", "--apply", "--update-env-only");
        Assert.True(r.ExitCode == 0, r.Stdout + r.Stderr);
        var rotated = env.Read();
        Assert.Equal(env.OldJwt, rotated["JWT_PREVIOUS_SIGNING_KEY"]);
        Assert.NotEqual(env.OldJwt, rotated["JWT_SIGNING_KEY"]);
        Assert.True(rotated["JWT_SIGNING_KEY"].Length >= 64, "new JWT key should be high entropy");
        Assert.DoesNotContain(rotated["JWT_SIGNING_KEY"], r.Stdout + r.Stderr);

        var drop = RunBash(ScriptPath, "--env-file", env.Path_, "--drop-previous-jwt", "--apply", "--update-env-only");
        Assert.True(drop.ExitCode == 0, drop.Stdout + drop.Stderr);
        var dropped = env.Read();
        Assert.Equal("", dropped["JWT_PREVIOUS_SIGNING_KEY"]);
        Assert.Equal(rotated["JWT_SIGNING_KEY"], dropped["JWT_SIGNING_KEY"]);
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(env.Path_));
    }
}
