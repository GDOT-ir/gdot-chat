using System.Diagnostics;
using System.Text.RegularExpressions;

namespace GdotChat.Tests.Integration;

/// <summary>
/// SEC-16: backup/restore script hardening contract.
///  - backup-postgres.sh and backup-minio.sh always encrypt with age (AEAD) to BACKUP_AGE_RECIPIENT,
///    never fall back to unauthenticated openssl AES-256-CBC, stream straight into age (no plaintext
///    temp files), and publish the .age file atomically.
///  - backup-minio.sh exports the bucket through the S3 API with rc instead of tar-ing RustFS /data.
///  - restore-postgres.sh and restore-minio.sh accept only .age files, require --confirm-overwrite,
///    fail closed on a missing .sha256 unless --skip-checksum, and authenticate the archive with
///    age before touching the live database or bucket.
///  - restore-minio.sh writes objects back with SSE-S3.
/// Pure file-content checks plus an optional bash -n syntax check; no Docker, no age binary, no network.
/// </summary>
public class BackupScriptsSecuritySec16Tests
{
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

    private static string ScriptPath(string name) => Path.Combine(RepoRoot(), "deploy", "scripts", name);

    private static string Script(string name) => File.ReadAllText(ScriptPath(name)).Replace("\r\n", "\n");

    /// <summary>Script text without comment-only lines, so documentation cannot satisfy a check.</summary>
    private static string Code(string name) =>
        string.Join("\n", Script(name).Split('\n').Where(l => !l.TrimStart().StartsWith('#')));

    private static int IndexOfOrFail(string text, string needle, string script)
    {
        var i = text.IndexOf(needle, StringComparison.Ordinal);
        Assert.True(i >= 0, $"{script}: expected to find '{needle}'");
        return i;
    }

    // ================================================================ existence & syntax

    [Theory]
    [InlineData("backup-postgres.sh")]
    [InlineData("backup-minio.sh")]
    [InlineData("restore-postgres.sh")]
    [InlineData("restore-minio.sh")]
    public void Script_exists_and_starts_with_strict_bash(string name)
    {
        Assert.True(File.Exists(ScriptPath(name)), $"{name} is missing");
        var text = Script(name);
        Assert.StartsWith("#!/usr/bin/env bash\n", text);
        Assert.Contains("set -euo pipefail", text);
    }

    [Theory]
    [InlineData("backup-postgres.sh")]
    [InlineData("backup-minio.sh")]
    [InlineData("restore-postgres.sh")]
    [InlineData("restore-minio.sh")]
    public void Script_is_executable_on_unix(string name)
    {
        if (OperatingSystem.IsWindows()) return;
        var mode = File.GetUnixFileMode(ScriptPath(name));
        Assert.True(mode.HasFlag(UnixFileMode.UserExecute), $"{name} is not executable");
    }

    [Theory]
    [InlineData("backup-postgres.sh")]
    [InlineData("backup-minio.sh")]
    [InlineData("restore-postgres.sh")]
    [InlineData("restore-minio.sh")]
    public void Script_passes_bash_syntax_check_when_bash_is_available(string name)
    {
        var bash = FindOnPath("bash");
        if (bash is null) return; // syntax is additionally covered by the structural checks
        var psi = new ProcessStartInfo(bash)
        {
            RedirectStandardError = true,
            RedirectStandardOutput = true,
            UseShellExecute = false,
        };
        psi.ArgumentList.Add("-n");
        psi.ArgumentList.Add(ScriptPath(name));
        using var p = Process.Start(psi)!;
        var stderr = p.StandardError.ReadToEnd();
        Assert.True(p.WaitForExit(30_000), "bash -n timed out");
        Assert.True(p.ExitCode == 0, $"{name}: bash -n failed: {stderr}");
    }

    private static string? FindOnPath(string exe)
    {
        var path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var dir in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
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

    // ================================================================ no legacy CBC anywhere

    [Theory]
    [InlineData("backup-postgres.sh")]
    [InlineData("backup-minio.sh")]
    [InlineData("restore-postgres.sh")]
    [InlineData("restore-minio.sh")]
    public void Script_has_no_unauthenticated_openssl_or_passphrase_fallback(string name)
    {
        var text = Script(name);
        Assert.DoesNotContain("aes-256-cbc", text, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("openssl enc", text, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("BACKUP_PASSPHRASE_FILE", text);
        Assert.DoesNotContain("*.enc)", text);
    }

    [Fact]
    public void Env_example_and_ops_docs_no_longer_reference_passphrase_fallback()
    {
        var root = RepoRoot();
        foreach (var rel in new[] { "docs/OPERATIONS.md", "deploy/AGENTS.md", "docs/DEPLOYMENT.md" })
        {
            var text = File.ReadAllText(Path.Combine(root, rel));
            Assert.DoesNotContain("BACKUP_PASSPHRASE_FILE", text);
            Assert.DoesNotContain("aes-256-cbc", text, StringComparison.OrdinalIgnoreCase);
        }
        var example = Path.Combine(root, "deploy", ".env.prod.example");
        if (File.Exists(example)) // gitignored template; checked when present in the checkout
        {
            var text = File.ReadAllText(example);
            Assert.DoesNotContain("BACKUP_PASSPHRASE_FILE", text);
            Assert.Contains("BACKUP_AGE_RECIPIENT=", text);
        }
    }

    // ================================================================ backups

    [Theory]
    [InlineData("backup-postgres.sh")]
    [InlineData("backup-minio.sh")]
    public void Backup_requires_age_recipient_and_age_binary_before_doing_work(string name)
    {
        var code = Code(name);
        Assert.Matches(new Regex(@"if \[\[ -z ""\$BACKUP_AGE_RECIPIENT"" \]\]"), code);
        var guard = IndexOfOrFail(code, @"-z ""$BACKUP_AGE_RECIPIENT""", name);
        var ageCheck = IndexOfOrFail(code, "command -v age", name);
        var encrypt = IndexOfOrFail(code, @"age -r ""$BACKUP_AGE_RECIPIENT"" -o ""$TMP_OUT""", name);
        Assert.True(guard < encrypt, $"{name}: recipient guard must run before encryption");
        Assert.True(ageCheck < encrypt, $"{name}: age availability check must run before encryption");
        Assert.Contains("exit 1", code[guard..encrypt]);
    }

    [Theory]
    [InlineData("backup-postgres.sh")]
    [InlineData("backup-minio.sh")]
    public void Backup_streams_directly_into_age_without_plaintext_temp_files(string name)
    {
        var code = Code(name);
        Assert.DoesNotContain("TMP_TAR", code);
        Assert.DoesNotContain("TMP_PLAIN", code);
        Assert.DoesNotContain("mktemp ", code.Replace("mktemp -d /tmp/gdot-minio-", ""));
        // The producer is piped into age, which writes only the encrypted partial file.
        Assert.Matches(new Regex(@"\|\s*age -r ""\$BACKUP_AGE_RECIPIENT"" -o ""\$TMP_OUT"""), code);
    }

    [Theory]
    [InlineData("backup-postgres.sh")]
    [InlineData("backup-minio.sh")]
    public void Backup_publishes_output_atomically_and_cleans_partial_file(string name)
    {
        var code = Code(name);
        Assert.Contains(".partial", code);
        Assert.Contains(@"trap 'rm -f ""$TMP_OUT""' EXIT", code);
        var encrypt = IndexOfOrFail(code, @"-o ""$TMP_OUT""", name);
        var mv = IndexOfOrFail(code, @"mv -f ""$TMP_OUT"" ""$OUT_FILE""", name);
        Assert.True(encrypt < mv, $"{name}: partial file must be renamed only after encryption succeeds");
    }

    [Theory]
    [InlineData("backup-postgres.sh")]
    [InlineData("backup-minio.sh")]
    public void Backup_writes_sha256_sidecar_and_restricts_permissions(string name)
    {
        var code = Code(name);
        Assert.Contains(@"$(basename ""$OUT_FILE"").sha256", code);
        Assert.Contains("sha256sum", code);
        Assert.Contains("shasum -a 256", code);
        Assert.Contains(@"chmod 600 ""$OUT_FILE""", code);
        Assert.Contains(@"chmod 600 ""${OUT_FILE}.sha256""", code);
        Assert.Contains("umask 077", code);
    }

    [Fact]
    public void Backup_postgres_pipes_pg_dump_through_gzip_into_age()
    {
        var code = Code("backup-postgres.sh");
        Assert.Matches(new Regex(@"pg_dump[^|]*\|\s*gzip -9\s*\\\s*\|\s*age -r ""\$BACKUP_AGE_RECIPIENT"""), code);
        Assert.Contains(".sql.gz.age", code);
    }

    [Fact]
    public void Backup_minio_exports_via_s3_api_not_raw_data_directory()
    {
        var code = Code("backup-minio.sh");
        Assert.DoesNotMatch(new Regex(@"tar\s+[^\n]*-C\s+/data"), code);
        Assert.DoesNotContain("-C /data", code);
        Assert.Contains("rc alias set", code);
        Assert.Contains(@"rc mirror ""gdotbackup/$bucket""", code);
        Assert.Contains(@"tar -czf - -C ""$stage"" objects", code);
        Assert.Contains(".tar.gz.age", code);
    }

    [Fact]
    public void Backup_minio_stages_in_private_container_dir_removed_on_exit()
    {
        var code = Code("backup-minio.sh");
        Assert.Contains("umask 077", code);
        Assert.Contains("mktemp -d /tmp/gdot-minio-export.", code);
        Assert.Contains(@"trap 'rm -rf ""$stage""' EXIT", code);
        // rc progress must not pollute the tar stream on stdout.
        Assert.Contains("--no-progress >&2", code);
    }

    // ================================================================ restores

    [Theory]
    [InlineData("restore-postgres.sh")]
    [InlineData("restore-minio.sh")]
    public void Restore_requires_confirm_overwrite(string name)
    {
        var code = Code(name);
        Assert.Contains("--confirm-overwrite)", code);
        Assert.Matches(new Regex(@"if \[\[ ""\$CONFIRM_OVERWRITE"" -ne 1 \]\]"), code);
    }

    [Theory]
    [InlineData("restore-postgres.sh")]
    [InlineData("restore-minio.sh")]
    public void Restore_accepts_only_age_files(string name)
    {
        var code = Code(name);
        Assert.Matches(new Regex(@"case ""\$BACKUP_FILE"" in\s*\*\.age\) ;;\s*\*\)[\s\S]*?exit 1"), code);
        Assert.Contains("--age-identity)", code);
        Assert.Contains(@"age -d -i ""$AGE_IDENTITY""", code);
    }

    [Theory]
    [InlineData("restore-postgres.sh")]
    [InlineData("restore-minio.sh")]
    public void Restore_checksum_is_fail_closed_unless_skip_checksum(string name)
    {
        var code = Code(name);
        Assert.Contains("--skip-checksum)", code);
        Assert.Contains(@"-c ""$(basename ""$CHECKSUM_FILE"")""", code);
        var missing = IndexOfOrFail(code, @"elif [[ ""$SKIP_CHECKSUM"" -eq 1 ]]; then", name);
        var tail = code[missing..];
        Assert.Matches(new Regex(@"else\s*\n\s*echo ""ERROR: Checksum file not found[\s\S]*?exit 1"), tail);
        Assert.DoesNotContain("proceeding without checksum verification", code);
    }

    [Theory]
    [InlineData("restore-postgres.sh")]
    [InlineData("restore-minio.sh")]
    public void Restore_pre_verifies_age_authentication_before_any_destructive_step(string name)
    {
        var code = Code(name);
        var pre = IndexOfOrFail(code, @"age -d -i ""$AGE_IDENTITY"" ""$BACKUP_FILE"" | gzip -t", name);
        var destructive = name == "restore-postgres.sh"
            ? IndexOfOrFail(code, "stop api", name)
            : IndexOfOrFail(code, "Restoring objects into bucket", name);
        Assert.True(pre < destructive, $"{name}: pre-verification must happen before the destructive restore");
        Assert.Contains("Nothing was changed.", code);
        Assert.DoesNotContain("mktemp ", code.Replace("mktemp -d /tmp/gdot-minio-", "")); // no plaintext temp files on the host
    }

    [Fact]
    public void Restore_postgres_streams_decryption_into_psql()
    {
        var code = Code("restore-postgres.sh");
        Assert.Matches(new Regex(@"age -d -i ""\$AGE_IDENTITY"" ""\$BACKUP_FILE""\s*\\\s*\|\s*gzip -dc\s*\\\s*\|\s*docker compose[\s\S]*?psql -v ON_ERROR_STOP=1"), code);
    }

    [Fact]
    public void Restore_minio_uploads_through_s3_with_sse_s3_and_removes_extras()
    {
        var code = Code("restore-minio.sh");
        Assert.Contains(@"rc cp -r --enc-s3 ""gdotrestore/$bucket""", code);
        Assert.Contains(@"rc mirror ""$stage/objects"" ""gdotrestore/$bucket"" --overwrite --remove", code);
        Assert.DoesNotContain("/data", code);
        Assert.Contains("mktemp -d /tmp/gdot-minio-restore.", code);
        Assert.Contains(@"trap 'rm -rf ""$stage""' EXIT", code);
        Assert.Contains("! -type f ! -type d", code);
        var upload = IndexOfOrFail(code, "--enc-s3", "restore-minio.sh");
        var remove = IndexOfOrFail(code, "--remove", "restore-minio.sh");
        Assert.True(upload < remove, "objects must be uploaded with SSE-S3 before extras are removed");
    }

    [Fact]
    public void Operations_docs_describe_restore_minio()
    {
        var ops = File.ReadAllText(Path.Combine(RepoRoot(), "docs", "OPERATIONS.md"));
        Assert.Contains("restore-minio.sh", ops);
        Assert.Contains("--age-identity", ops);
    }
}
