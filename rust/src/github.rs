//! Pinned gh-manager CLI transport for the Rust port. Secrets use stdin only.
use anyhow::{bail, Context, Result};
use serde_json::Value;
use std::{path::Path, process::Stdio};
use tokio::{io::AsyncWriteExt, process::Command};

/// Published release shared with the JavaScript CLI.
pub const GH_MANAGER_PACKAGE: &str = "@link-foundation/gh-manager@3.1.0";

/// GitHub command transport, injectable for deterministic discovery tests.
#[allow(async_fn_in_trait)]
pub trait GithubGateway {
    /// Collect redacted Central recovery evidence without writing any settings.
    async fn central_selection(&self, _input: Value) -> Result<Value> {
        Ok(serde_json::json!({"status":"unknown"}))
    }

    /// Execute exact arguments and return structured, nonsensitive output.
    async fn call(&self, args: &[String], input: Option<&str>, cwd: &Path) -> Result<Value>;

    /// Starts a bounded file reader for one repository. Injected gateways can
    /// leave this unset to provide fixture files through `call`.
    fn scan_file_command(&self, _slug: &str, _reference: Option<&str>) -> Option<Command> {
        None
    }

    /// Latest default-branch workflow runs; transports can bound each eligible event.
    async fn release_runs(
        &self,
        slug: &str,
        workflow: &str,
        branch: &str,
        cwd: &Path,
    ) -> Result<Value> {
        self.call(
            &[
                "runs".into(),
                "list".into(),
                slug.into(),
                "--workflow".into(),
                workflow.into(),
                "--branch".into(),
                branch.into(),
            ],
            None,
            cwd,
        )
        .await
    }

    /// The commit a branch points at, so every scan read uses one immutable
    /// tree. `None` keeps reads on the branch (unsupported or unreadable).
    async fn head_commit(&self, _slug: &str, _branch: &str, _cwd: &Path) -> Option<String> {
        None
    }

    /// One read-only GitHub REST document; `None` is a 404. Transports
    /// without REST access report the read as unsupported.
    async fn rest(&self, endpoint: &str, _cwd: &Path) -> Result<Option<Value>> {
        anyhow::bail!("GitHub REST read {endpoint} is unsupported by this gateway")
    }

    /// Explicit REST mutation; request bodies use stdin, never shell interpolation.
    async fn mutate(
        &self,
        _method: &str,
        _endpoint: &str,
        _body: Option<&Value>,
        _cwd: &Path,
    ) -> Result<Value> {
        anyhow::bail!("GitHub REST mutations are unsupported by this gateway")
    }

    /// The plain-text log of one Actions job, never printed by callers.
    async fn job_log(&self, slug: &str, job: u64, _cwd: &Path) -> Result<String> {
        anyhow::bail!("job log {slug}#{job} is unsupported by this gateway")
    }
}

/// Resolves the pinned package through npm; no ambient gh-manager is required.
pub struct GhManager;
impl GithubGateway for GhManager {
    async fn central_selection(&self, input: Value) -> Result<Value> {
        crate::provider_driver::run(input, true).await
    }

    fn scan_file_command(&self, slug: &str, reference: Option<&str>) -> Option<Command> {
        Some(crate::account_scan_files::scan_file_command(
            slug, reference,
        ))
    }

    async fn mutate(
        &self,
        method: &str,
        endpoint: &str,
        body: Option<&Value>,
        cwd: &Path,
    ) -> Result<Value> {
        let mut command = Command::new("gh");
        command
            .args(["api", "--method", method, endpoint])
            .current_dir(cwd);
        if body.is_some() {
            command.args(["--input", "-"]);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            if let Some(body) = body {
                stdin.write_all(body.to_string().as_bytes()).await?;
            }
        }
        let result = child.wait_with_output().await?;
        if !result.status.success() {
            bail!("GitHub {method} request failed; no credentials were logged");
        }
        if result.stdout.is_empty() {
            return Ok(Value::Null);
        }
        Ok(serde_json::from_slice(&result.stdout)?)
    }
    async fn rest(&self, endpoint: &str, cwd: &Path) -> Result<Option<Value>> {
        let (status, body, _) = github_api(endpoint.trim_start_matches('/'), cwd).await?;
        match status {
            200..=299 => Ok(Some(body)),
            404 => Ok(None),
            _ => anyhow::bail!("GitHub HTTP {status} for {endpoint}"),
        }
    }

    async fn job_log(&self, slug: &str, job: u64, cwd: &Path) -> Result<String> {
        let output = Command::new("gh")
            .args(["api", &format!("repos/{slug}/actions/jobs/{job}/logs")])
            .current_dir(cwd)
            .output()
            .await?;
        // New gh versions refuse ANSI logs even on a captured pipe. These
        // bytes are parsed internally and never relayed to the terminal.
        let output = if !output.status.success()
            && String::from_utf8_lossy(&output.stderr).contains("--allow-escape-sequences")
        {
            Command::new("gh")
                .args([
                    "api",
                    "--allow-escape-sequences",
                    &format!("repos/{slug}/actions/jobs/{job}/logs"),
                ])
                .current_dir(cwd)
                .output()
                .await?
        } else {
            output
        };
        if !output.status.success() {
            anyhow::bail!("job log {slug}#{job} is unavailable");
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    async fn head_commit(&self, slug: &str, branch: &str, cwd: &Path) -> Option<String> {
        let branch = crate::registry_state::encode_uri_component(branch);
        let (status, body, _) = github_api(&format!("repos/{slug}/commits/{branch}"), cwd)
            .await
            .ok()?;
        let sha = body["sha"].as_str().filter(|_| status == 200)?;
        (sha.len() == 40
            && sha
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
        .then(|| sha.to_owned())
    }
    async fn release_runs(
        &self,
        slug: &str,
        workflow: &str,
        branch: &str,
        cwd: &Path,
    ) -> Result<Value> {
        let mut runs = Vec::new();
        for event in ["push", "workflow_dispatch"] {
            let workflow = crate::registry_state::encode_uri_component(workflow);
            let endpoint = format!("repos/{slug}/actions/workflows/{workflow}/runs");
            let mut filtered = true;
            let mut page = 1;
            loop {
                let mut url = reqwest::Url::parse(&format!("https://api.github.com/{endpoint}"))?;
                url.query_pairs_mut().extend_pairs([
                    ("event", event),
                    ("per_page", if filtered { "1" } else { "100" }),
                    ("page", &page.to_string()),
                ]);
                if filtered {
                    url.query_pairs_mut().append_pair("branch", branch);
                }
                let endpoint = format!(
                    "{}?{}",
                    url.path().trim_start_matches('/'),
                    url.query().unwrap_or_default()
                );
                let (status, document, next) = github_api(&endpoint, cwd).await?;
                if status == 404 && filtered {
                    filtered = false;
                    continue;
                }
                if status != 200 {
                    bail!("could not list the release workflow runs (HTTP {status})");
                }
                let matching: Vec<_> = document["workflow_runs"]
                    .as_array()
                    .context("invalid release runs list")?
                    .iter()
                    .filter(|run| run["head_branch"] == branch && run["event"] == event)
                    .cloned()
                    .collect();
                let found = !matching.is_empty();
                runs.extend(matching);
                if filtered || found || !next {
                    break;
                }
                page += 1;
            }
        }
        Ok(Value::Array(runs))
    }

    async fn call(&self, args: &[String], input: Option<&str>, cwd: &Path) -> Result<Value> {
        let node = Command::new("node")
            .arg("--version")
            .output()
            .await
            .context("Node.js 26.14 or newer and npm are required for gh-manager")?;
        let version = String::from_utf8_lossy(&node.stdout).trim().to_owned();
        if !node.status.success() || !crate::prerequisites::supports_node(&version) {
            bail!("package-registry-manager needs Node.js 26.14 or newer (found {version})");
        }
        let read = input.is_none()
            && matches!(
                args.get(1).map(String::as_str),
                Some("list" | "files" | "logs" | "view")
            );
        let rate_limited = regex::Regex::new(r"(?i)(?:HTTP|GitHub[^\n]*?)\s*(?:403|429)\b")?;
        let after = regex::Regex::new(r"(?i)retry-after:\s*([^\r\n]+)")?;
        let expired = regex::Regex::new(r"GitHub log download \d{3}")?;
        for attempt in 0..4 {
            let mut command = Command::new(if cfg!(windows) { "npx.cmd" } else { "npx" });
            command.args(["--yes", "--package", GH_MANAGER_PACKAGE, "gh-manager"]);
            let mut child = command
                .args(args)
                .arg("--json")
                .current_dir(cwd)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .context("Node.js and npm are required to run the pinned gh-manager CLI")?;
            if let Some(mut stdin) = child.stdin.take() {
                if let Some(value) = input {
                    stdin
                        .write_all(value.as_bytes())
                        .await
                        .context("cannot send secret to gh-manager")?;
                }
            }
            let result = child.wait_with_output().await?;
            if !result.status.success() {
                let diagnostic = String::from_utf8_lossy(&result.stderr);
                if read && attempt < 3 && transient_read(&diagnostic) {
                    read_backoff(attempt).await;
                    continue;
                }
                if read
                    && attempt < 3
                    && rate_limited.is_match(&diagnostic)
                    && (diagnostic.to_ascii_lowercase().contains("rate limit")
                        || diagnostic.contains("429")
                        || after.is_match(&diagnostic))
                {
                    let capture = after.captures(&diagnostic);
                    let retry_after = capture.as_ref().and_then(|value| value.get(1));
                    let wait = github_retry_delay(retry_after.map(|value| value.as_str()), attempt);
                    if log_rate_wait(wait, attempt) {
                        tokio::time::sleep(wait).await;
                        continue;
                    }
                }
                if input.is_none() {
                    if let Some(message) = expired.find(&String::from_utf8_lossy(&result.stderr)) {
                        bail!("{}", message.as_str());
                    }
                }
                bail!("gh-manager operation failed; check GitHub authentication and permissions (output withheld)");
            }
            let parsed = serde_json::from_slice(&result.stdout);
            if read && attempt < 3 && parsed.is_err() {
                read_backoff(attempt).await;
                continue;
            }
            return parsed.context("gh-manager returned invalid JSON (output withheld)");
        }
        unreachable!("bounded read attempts return a result")
    }
}

pub(crate) fn transient_read(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    !lower.contains("abort")
        && [
            "timeout",
            "timed out",
            "econnreset",
            "econnrefused",
            "eai_again",
            "connection reset",
            "unexpected eof",
            "network is unreachable",
            "und_err_socket",
            "fetch failed",
            "temporary failure",
        ]
        .iter()
        .any(|word| lower.contains(word))
}

async fn read_backoff(attempt: u32) {
    tokio::time::sleep(std::time::Duration::from_secs(1 << attempt)).await;
}

// gh supplies authentication; headers remain available for rate-limit backoff.
async fn github_api(endpoint: &str, cwd: &Path) -> Result<(u16, Value, bool)> {
    read_api(
        || async {
            Command::new("gh")
                .args(["api", "--include", endpoint])
                .current_dir(cwd)
                .kill_on_drop(true)
                .output()
                .await
        },
        tokio::time::sleep,
    )
    .await
}

async fn read_api<F, D>(
    mut read: impl FnMut() -> F,
    mut pause: impl FnMut(std::time::Duration) -> D,
) -> Result<(u16, Value, bool)>
where
    F: std::future::Future<Output = std::io::Result<std::process::Output>>,
    D: std::future::Future<Output = ()>,
{
    for attempt in 0..4 {
        let output = read().await?;
        if attempt < 3
            && !output.status.success()
            && transient_read(&String::from_utf8_lossy(&output.stderr))
        {
            pause(std::time::Duration::from_secs(1 << attempt)).await;
            continue;
        }
        let response = String::from_utf8_lossy(&output.stdout).replace("\r\n", "\n");
        let (headers, body) = response
            .split_once("\n\n")
            .context("GitHub returned no response headers")?;
        let status = headers
            .split_whitespace()
            .nth(1)
            .and_then(|value| value.parse::<u16>().ok())
            .context("GitHub returned no HTTP status")?;
        let header = |name: &str| {
            headers.lines().find_map(|line| {
                line.split_once(':')
                    .filter(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, value)| value.trim())
            })
        };
        let retry_after = header("retry-after");
        let quota_exhausted = header("x-ratelimit-remaining") == Some("0");
        let rate_limited = status == 429
            || (status == 403
                && (retry_after.is_some()
                    || quota_exhausted
                    || body.to_ascii_lowercase().contains("rate limit")));
        if rate_limited && attempt < 3 {
            let reset_wait = header("x-ratelimit-reset")
                .filter(|_| quota_exhausted)
                .and_then(|value| value.parse::<i64>().ok())
                .map_or(0, |reset| {
                    u64::try_from(
                        reset.saturating_sub(time::OffsetDateTime::now_utc().unix_timestamp()),
                    )
                    .unwrap_or_default()
                });
            let wait = github_retry_delay(retry_after, attempt)
                .max(std::time::Duration::from_secs(reset_wait));
            if log_rate_wait(wait, attempt) {
                pause(wait).await;
                continue;
            }
        }
        let parsed = serde_json::from_str(body);
        let document = if status == 200 {
            if attempt < 3 && (parsed.is_err() || !output.status.success()) {
                pause(std::time::Duration::from_secs(1 << attempt)).await;
                continue;
            }
            if !output.status.success() {
                bail!("GitHub read unavailable");
            }
            parsed.context("GitHub returned incomplete JSON")?
        } else {
            parsed.unwrap_or(Value::Null)
        };
        return Ok((
            status,
            document,
            header("link").is_some_and(|value| value.contains("rel=\"next\"")),
        ));
    }
    unreachable!("bounded API attempts return a result")
}

fn github_retry_delay(retry_after: Option<&str>, attempt: u32) -> std::time::Duration {
    retry_after.map_or(std::time::Duration::from_secs(60), |header| {
        crate::request_policy::retry_delay(Some(header), attempt)
    })
}

fn log_rate_wait(wait: std::time::Duration, attempt: u32) -> bool {
    if wait > std::time::Duration::from_secs(120) {
        eprintln!(
            "GitHub rate-limit wait is {}ms; resume after the limit resets",
            wait.as_millis()
        );
        return false;
    }
    eprintln!(
        "GitHub read rate limited; retry {}/3 in {}ms",
        attempt + 1,
        wait.as_millis()
    );
    true
}

/// Registry-supplied patterns, shared with the JavaScript port.
#[must_use]
pub fn failure_patterns(registry: Option<crate::Registry>) -> Vec<String> {
    let document: Value = serde_json::from_str(include_str!("publishing-policy.json"))
        .expect("checked registry policies");
    if let Some(registry) = registry {
        return document[registry.to_string()]
            .as_array()
            .map_or_default(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect()
            });
    }
    document
        .as_object()
        .expect("policy map")
        .values()
        .filter_map(Value::as_array)
        .flatten()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

/// Collect a complete run or attempt before making recovery decisions.
#[allow(clippy::future_not_send)]
pub async fn run_jobs(gateway: &impl GithubGateway, path: &str, cwd: &Path) -> Result<Value> {
    let (mut size, mut offset) = (100usize, 0usize);
    let mut jobs = Vec::new();
    let mut ids = std::collections::BTreeSet::new();
    let mut total = None;
    for _ in 0..100 {
        let mut endpoint = format!("{path}?per_page={size}");
        if offset > 0 {
            use std::fmt::Write as _;
            write!(endpoint, "&page={}", offset / size + 1)?;
        }
        let doc = match gateway.rest(&endpoint, cwd).await {
            Ok(Some(doc)) => doc,
            Err(error)
                if size > 10
                    && ["502", "503", "504", "gateway"]
                        .iter()
                        .any(|word| error.to_string().contains(word)) =>
            {
                tokio::time::sleep(std::time::Duration::from_millis(if size == 100 {
                    100
                } else {
                    200
                }))
                .await;
                size = if size == 100 { 50 } else { 10 };
                continue;
            }
            Err(error) => return Err(error),
            Ok(None) => bail!("GitHub job evidence unavailable"),
        };
        let rows = doc["jobs"]
            .as_array()
            .context("GitHub job evidence unavailable")?;
        total = doc["total_count"].as_u64().or(total);
        for job in rows {
            if job["id"].as_u64().is_none_or(|id| ids.insert(id)) {
                jobs.push(job.clone());
            }
        }
        offset += rows.len();
        if total.map_or(rows.len() < size, |n| jobs.len() as u64 >= n) {
            return Ok(serde_json::json!({"jobs":jobs,"total_count":jobs.len()}));
        }
        if rows.len() < size {
            break;
        }
    }
    bail!("Incomplete GitHub job evidence")
}

#[cfg(all(test, unix))]
mod read_tests {
    use super::read_api;
    use std::{
        future::ready,
        os::unix::process::ExitStatusExt,
        process::{ExitStatus, Output},
    };

    fn response(stdout: &str, stderr: &str) -> Output {
        Output {
            status: ExitStatus::from_raw(i32::from(!stderr.is_empty()) << 8),
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.as_bytes().to_vec(),
        }
    }

    #[tokio::test]
    async fn one_budget_for_timeout_rate_limit_and_incomplete_json() {
        let mut replies = [
            response("", "UND_ERR_CONNECT_TIMEOUT"),
            response("HTTP/2 429\nRetry-After: 3\n\n{}", "limited"),
            response("HTTP/2 200\n\n{", ""),
            response("HTTP/2 200\n\n{\"id\":42}", ""),
        ]
        .into_iter();
        let mut delays = vec![];
        let (_, run, _) = read_api(
            || ready(Ok(replies.next().unwrap())),
            |wait| {
                delays.push(wait.as_secs());
                ready(())
            },
        )
        .await
        .unwrap();
        assert_eq!(run["id"], 42);
        assert_eq!(delays, [1, 3, 4]);
    }

    #[tokio::test]
    async fn abort_stops_immediately_and_failed_retry_is_unavailable() {
        for (error, limit) in [("aborted after timeout", 1), ("connection reset", 4)] {
            let mut attempts = 0;
            let result = read_api(
                || {
                    attempts += 1;
                    ready(Ok(response("", error)))
                },
                |_| ready(()),
            )
            .await;
            assert!(result.is_err());
            assert_eq!(attempts, limit);
        }
    }
}
