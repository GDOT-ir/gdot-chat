using System.Reflection;
using System.Text;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Storage;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Minio;
using Minio.DataModel.Args;
using Minio.DataModel.Encryption;
using Minio.DataModel.Response;
using Minio.Exceptions;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-15: RustFS local KMS + SSE-S3 for attachment storage, and attachment bucket privacy.
///  - Production Compose contract: the minio (RustFS) service enables the local KMS with a fail-fast
///    master key and a dedicated rustfskms volume, never enables insecure dev defaults, the one-shot
///    init services prepare the key dir and default key, and the api requests SSE-S3.
///  - MinioAttachmentStorage behavior: every upload carries SSE-S3 when enabled, and bucket
///    initialization removes a public/anonymous bucket policy while accepting the normal
///    "no policy" (NoSuchBucketPolicy) private default.
/// All fixtures are created per test with an in-process fake IMinioClient; no Docker, no network,
/// and no .env file is read.
/// </summary>
public class RustfsKmsSseSec15Tests
{
    // ================================================================ Compose contract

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

    /// <summary>Lines of a top-level compose block (e.g. a service or "volumes"), excluding its header.</summary>
    private static List<string> TopLevelBlock(string compose, string name)
    {
        var lines = compose.Split('\n');
        var start = Array.FindIndex(lines, l => l == name + ":");
        Assert.True(start >= 0, $"top-level block '{name}' not found");
        var end = start + 1;
        while (end < lines.Length && (lines[end].Length == 0 || char.IsWhiteSpace(lines[end][0]))) end++;
        return lines[(start + 1)..end].ToList();
    }

    private static List<string> Service(string name) => TopLevelBlock(Compose(), "  " + name);

    /// <summary>Mapping entries of a 4-space-indented sub-block (environment/depends_on) of a service.</summary>
    private static Dictionary<string, string> SubMapping(List<string> service, string key)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        var start = service.FindIndex(l => l == "    " + key + ":");
        if (start < 0) return result;
        for (var i = start + 1; i < service.Count; i++)
        {
            var line = service[i];
            if (line.Trim().Length == 0 || line.TrimStart().StartsWith('#')) continue;
            var indent = line.Length - line.TrimStart().Length;
            if (indent <= 4) break;
            if (indent != 6) continue;
            var idx = line.IndexOf(':');
            if (idx < 0) continue;
            var k = line.Trim()[..(idx - (line.Length - line.TrimStart().Length))].Trim();
            var v = line[(idx + 1)..].Trim();
            if (v.Length >= 2 && ((v[0] == '"' && v[^1] == '"') || (v[0] == '\'' && v[^1] == '\''))) v = v[1..^1];
            result[k] = v;
        }
        return result;
    }

    private static List<string> ListItems(List<string> service, string key)
    {
        var result = new List<string>();
        var start = service.FindIndex(l => l == "    " + key + ":");
        if (start < 0) return result;
        for (var i = start + 1; i < service.Count; i++)
        {
            var line = service[i];
            if (line.Trim().Length == 0 || line.TrimStart().StartsWith('#')) continue;
            if (line.Length - line.TrimStart().Length <= 4) break;
            var t = line.Trim();
            if (t.StartsWith("- ")) result.Add(t[2..].Trim());
        }
        return result;
    }

    [Theory]
    [InlineData("RUSTFS_KMS_ENABLE", "true")]
    [InlineData("RUSTFS_KMS_BACKEND", "local")]
    [InlineData("RUSTFS_KMS_KEY_DIR", "/kms")]
    [InlineData("RUSTFS_KMS_DEFAULT_KEY_ID", "gdot-sse-default")]
    public void Minio_service_enables_rustfs_local_kms(string key, string expected)
    {
        var env = SubMapping(Service("minio"), "environment");
        Assert.True(env.ContainsKey(key), $"minio.environment must define {key}");
        Assert.Equal(expected, env[key]);
    }

    [Fact]
    public void Kms_master_key_is_required_with_fail_fast_guard_and_no_default()
    {
        var env = SubMapping(Service("minio"), "environment");
        Assert.True(env.ContainsKey("RUSTFS_KMS_LOCAL_MASTER_KEY"));
        var value = env["RUSTFS_KMS_LOCAL_MASTER_KEY"];
        Assert.Matches(@"^\$\{RUSTFS_KMS_LOCAL_MASTER_KEY:\?[^}]+\}$", value);
        Assert.DoesNotContain(":-", value);
    }

    [Fact]
    public void Insecure_kms_dev_defaults_are_never_enabled()
    {
        // The variable may be mentioned in comments, but must never be assigned anywhere.
        var assignments = Compose().Split('\n')
            .Select(l => l.Trim())
            .Where(l => !l.StartsWith('#'))
            .Where(l => l.Contains("RUSTFS_KMS_ALLOW_INSECURE_DEV_DEFAULTS", StringComparison.Ordinal))
            .ToList();
        Assert.Empty(assignments);
    }

    [Fact]
    public void Kms_key_dir_uses_a_dedicated_declared_named_volume()
    {
        var keyDir = SubMapping(Service("minio"), "environment")["RUSTFS_KMS_KEY_DIR"];
        var mounts = ListItems(Service("minio"), "volumes");
        Assert.Contains("miniodata:/data", mounts);
        Assert.Contains($"rustfskms:{keyDir}", mounts);
        Assert.DoesNotContain($"miniodata:{keyDir}", mounts);

        var declared = TopLevelBlock(Compose(), "volumes").Select(l => l.Trim()).ToList();
        Assert.Contains("rustfskms:", declared);
    }

    [Fact]
    public void Api_requests_sse_s3_for_attachment_uploads()
    {
        var env = SubMapping(Service("api"), "environment");
        Assert.True(env.ContainsKey("Minio__UseServerSideEncryption"), "api must set Minio__UseServerSideEncryption");
        Assert.Equal("true", env["Minio__UseServerSideEncryption"]);
        Assert.True(new MinioOptions().UseServerSideEncryption == false, "default stays off for local dev");
    }

    [Fact]
    public void Api_waits_for_kms_default_key_bootstrap()
    {
        var api = Service("api");
        var depStart = api.FindIndex(l => l == "    depends_on:");
        Assert.True(depStart >= 0);
        var deps = string.Join('\n', api.Skip(depStart + 1).TakeWhile(l => l.Trim().Length == 0 || l.StartsWith("      ", StringComparison.Ordinal)));
        Assert.Contains("minio-kms-init:", deps);
        Assert.Contains("condition: service_completed_successfully", deps);
    }

    [Fact]
    public void Minio_waits_for_kms_volume_permission_init()
    {
        var minio = Service("minio");
        var depStart = minio.FindIndex(l => l == "    depends_on:");
        Assert.True(depStart >= 0, "minio must depend on minio-kms-perms");
        var deps = string.Join('\n', minio.Skip(depStart + 1).TakeWhile(l => l.Trim().Length == 0 || l.StartsWith("      ", StringComparison.Ordinal)));
        Assert.Contains("minio-kms-perms:", deps);
    }

    [Theory]
    [InlineData("minio-kms-perms")]
    [InlineData("minio-kms-init")]
    public void Kms_one_shot_services_use_pinned_rustfs_image_and_bootstrap_script(string service)
    {
        var block = Service(service);
        Assert.Contains(block, l => System.Text.RegularExpressions.Regex.IsMatch(l.Trim(), @"^image: rustfs/rustfs:1\.1\.0@sha256:[0-9a-f]{64}$"));
        Assert.Contains(block, l => l.Trim() == "restart: \"no\"");
        Assert.Contains(ListItems(block, "volumes"), v => v.StartsWith("rustfskms:", StringComparison.Ordinal));
        Assert.Contains(ListItems(block, "volumes"), v => v == "./scripts/rustfs-kms-bootstrap.sh:/opt/gdot/rustfs-kms-bootstrap.sh:ro");
        Assert.DoesNotContain(ListItems(block, "volumes"), v => v.Contains("miniodata", StringComparison.Ordinal));
    }

    [Fact]
    public void Bootstrap_init_targets_the_same_default_key_as_rustfs()
    {
        var serverKey = SubMapping(Service("minio"), "environment")["RUSTFS_KMS_DEFAULT_KEY_ID"];
        var initKey = SubMapping(Service("minio-kms-init"), "environment")["RUSTFS_KMS_DEFAULT_KEY_ID"];
        Assert.Equal(serverKey, initKey);
        Assert.Contains(Service("minio-kms-init"), l => l.Contains("ensure-default-key", StringComparison.Ordinal));
    }

    [Fact]
    public void Bootstrap_script_exists_secures_key_dir_and_creates_key_idempotently()
    {
        var path = Path.Combine(RepoRoot(), "deploy", "scripts", "rustfs-kms-bootstrap.sh");
        Assert.True(File.Exists(path));
        var script = File.ReadAllText(path);
        Assert.Contains("chmod 700", script);
        Assert.Contains("chown", script);
        Assert.Contains("rc admin kms key status", script);
        Assert.Contains("rc admin kms key create", script);
        Assert.Contains("set -eu", script);
    }

    [Fact]
    public void Legacy_minio_kms_variable_is_not_referenced_by_production_compose()
    {
        Assert.DoesNotContain("MINIO_KMS_SECRET_KEY", Compose());
    }

    // ================================================================ MinioAttachmentStorage behavior

    public class FakeMinio : DispatchProxy
    {
        public bool BucketExists = true;
        public string? Policy;
        public bool PolicyRemovalFails;
        public int MakeBucketCalls;
        public int RemovePolicyCalls;
        public readonly List<PutObjectArgs> Puts = new();

        public static (IMinioClient Client, FakeMinio Fake) Create()
        {
            var client = DispatchProxy.Create<IMinioClient, FakeMinio>();
            return (client, (FakeMinio)(object)client);
        }

        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            switch (targetMethod?.Name)
            {
                case nameof(IMinioClient.BucketExistsAsync):
                    return Task.FromResult(BucketExists);
                case nameof(IMinioClient.MakeBucketAsync):
                    MakeBucketCalls++;
                    BucketExists = true;
                    return Task.CompletedTask;
                case nameof(IMinioClient.GetPolicyAsync):
                    if (Policy is null)
                        throw new UnexpectedMinioException("MinIO API responded with message=The specified bucket does not have a bucket policy.");
                    return Task.FromResult(Policy);
                case nameof(IMinioClient.RemovePolicyAsync):
                    RemovePolicyCalls++;
                    if (!PolicyRemovalFails) Policy = null;
                    return Task.CompletedTask;
                case nameof(IMinioClient.PutObjectAsync):
                    Puts.Add((PutObjectArgs)args![0]!);
                    return Task.FromResult<PutObjectResponse>(null!);
                default:
                    throw new NotSupportedException("Unexpected IMinioClient call: " + targetMethod?.Name);
            }
        }
    }

    private static (MinioAttachmentStorage Storage, FakeMinio Fake) NewStorage(bool sse, string? bucket = null)
    {
        var (client, fake) = FakeMinio.Create();
        var options = new MinioOptions
        {
            Bucket = bucket ?? "sec15-" + Guid.NewGuid().ToString("N"),
            UseServerSideEncryption = sse,
        };
        return (new MinioAttachmentStorage(client, Options.Create(options), NullLogger<MinioAttachmentStorage>.Instance), fake);
    }

    private static Task Put(MinioAttachmentStorage s, Guid id, int chunk) =>
        s.PutChunkAsync(id, chunk, new MemoryStream(Encoding.UTF8.GetBytes("ciphertext-" + chunk)), 12);

    // PutObjectArgs.SSE is not public in Minio 7.0.0; read it reflectively.
    private static IServerSideEncryption? SseOf(PutObjectArgs args)
    {
        var prop = typeof(PutObjectArgs).GetProperty("SSE", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
        Assert.NotNull(prop);
        return (IServerSideEncryption?)prop!.GetValue(args);
    }

    private const string PublicReadPolicy =
        """{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["*"]},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::b/*"]}]}""";

    [Fact]
    public async Task Every_chunk_upload_requests_sse_s3_when_enabled()
    {
        var (storage, fake) = NewStorage(sse: true);
        var a = Guid.NewGuid();
        var b = Guid.NewGuid();
        await Put(storage, a, 0);
        await Put(storage, a, 1);
        await Put(storage, b, 0);

        Assert.Equal(3, fake.Puts.Count);
        foreach (var put in fake.Puts)
        {
            var sse = SseOf(put);
            Assert.NotNull(sse);
            Assert.IsType<SSES3>(sse);
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            sse!.Marshal(headers);
            Assert.Equal("AES256", headers["x-amz-server-side-encryption"]);
        }
    }

    [Fact]
    public async Task Chunk_upload_does_not_request_sse_when_disabled()
    {
        var (storage, fake) = NewStorage(sse: false);
        await Put(storage, Guid.NewGuid(), 0);
        Assert.Single(fake.Puts);
        Assert.Null(SseOf(fake.Puts[0]));
    }

    [Fact]
    public async Task Missing_bucket_policy_is_the_private_default_and_is_accepted()
    {
        var (storage, fake) = NewStorage(sse: true);
        fake.Policy = null;
        await Put(storage, Guid.NewGuid(), 0);
        Assert.Equal(0, fake.RemovePolicyCalls);
        Assert.Single(fake.Puts);
    }

    [Fact]
    public async Task Missing_bucket_is_created_and_left_private()
    {
        var (storage, fake) = NewStorage(sse: true);
        fake.BucketExists = false;
        await Put(storage, Guid.NewGuid(), 0);
        Assert.Equal(1, fake.MakeBucketCalls);
        Assert.Equal(0, fake.RemovePolicyCalls);
    }

    public static TheoryData<string> PublicPolicies() => new()
    {
        """{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["*"]},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::b/*"]}]}""",
        """{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":"*"},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::b/*"]}]}""",
        """{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":"*","Action":["s3:GetObject"],"Resource":["arn:aws:s3:::b/*"]}]}""",
        """{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["arn:aws:iam::123:user/x","*"]},"Action":["s3:ListBucket"],"Resource":["arn:aws:s3:::b"]}]}""",
        """{"Version":"2012-10-17","Statement":{"Effect":"Allow","Principal":{"AWS":"*"},"Action":"s3:GetObject","Resource":"arn:aws:s3:::b/*"}}""",
    };

    [Theory]
    [MemberData(nameof(PublicPolicies))]
    public async Task Public_bucket_policy_is_removed_on_initialization(string policy)
    {
        var (storage, fake) = NewStorage(sse: true);
        fake.Policy = policy;
        await Put(storage, Guid.NewGuid(), 0);
        Assert.Equal(1, fake.RemovePolicyCalls);
        Assert.Null(fake.Policy);
        Assert.Single(fake.Puts);
    }

    public static TheoryData<string> PrivatePolicies() => new()
    {
        """{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["arn:aws:iam::123:user/backup"]},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::b/*"]}]}""",
        """{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Principal":{"AWS":["*"]},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::b/*"]}]}""",
        "",
        "not json",
    };

    [Theory]
    [MemberData(nameof(PrivatePolicies))]
    public async Task Non_anonymous_bucket_policy_is_left_untouched(string policy)
    {
        var (storage, fake) = NewStorage(sse: true);
        fake.Policy = policy;
        await Put(storage, Guid.NewGuid(), 0);
        Assert.Equal(0, fake.RemovePolicyCalls);
        Assert.Equal(policy, fake.Policy);
    }

    [Fact]
    public async Task Initialization_fails_closed_when_public_policy_cannot_be_removed()
    {
        var (storage, fake) = NewStorage(sse: true);
        fake.Policy = PublicReadPolicy;
        fake.PolicyRemovalFails = true;
        await Assert.ThrowsAsync<InvalidOperationException>(() => Put(storage, Guid.NewGuid(), 0));
        Assert.Empty(fake.Puts);

        // Once removal works, the next attempt succeeds (bucket not marked ready after failure).
        fake.PolicyRemovalFails = false;
        await Put(storage, Guid.NewGuid(), 0);
        Assert.Single(fake.Puts);
    }

    [Fact]
    public async Task Bucket_privacy_is_checked_once_per_process()
    {
        var (storage, fake) = NewStorage(sse: true);
        fake.Policy = PublicReadPolicy;
        await Put(storage, Guid.NewGuid(), 0);
        await Put(storage, Guid.NewGuid(), 1);
        Assert.Equal(1, fake.RemovePolicyCalls);
    }
}
