//! Attribute an npm preflight failure to the package exchange at the failed revision.

use super::Session;
use anyhow::{ensure, Context, Result};
use regex::Regex;
use serde_json::Value;

pub(super) fn first_failure(run: &Value) -> bool {
    run["event"] == "push"
        && run["status"] == "completed"
        && run["conclusion"] == "failure"
        && run["run_attempt"]
            .as_u64()
            .or_else(|| run["attempt"].as_u64())
            == Some(1)
        && run["headSha"]
            .as_str()
            .is_some_and(|sha| sha.len() == 40 && sha.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

pub(super) fn skipped_publish(jobs: &[Value]) -> bool {
    jobs.iter().any(|job| {
        job["conclusion"] == "skipped"
            && job["name"].as_str().is_some_and(|name| {
                name.split_whitespace()
                    .any(|word| word.eq_ignore_ascii_case("publish"))
            })
    })
}

fn exchange_lines(log: &str, slug: &str, workflow: &str) -> Option<(usize, usize)> {
    let diagnostic = format!("Verify npm access for {slug}, Trusted Publisher workflow {workflow} and Allowed actions > npm publish");
    let (_, stack) = log.split_once(&diagnostic)?;
    let stack: String = stack.chars().take(2048).collect();
    let trace = Regex::new(r"(?s)\[cause\]: HttpError: HTTP 404 Not Found[^\n]*\n[^\n]*at token \([^\n]*/scripts/npm-identity\.mjs:\d+:\d+\).*?at async file:[^\n]*/scripts/npm-identity\.mjs:(\d+):\d+.*?at async verifyIdentity [^\n]*.*?at async file:[^\n]*/scripts/setup-npm\.mjs:(\d+):\d+").expect("valid npm stack");
    let positions = trace.captures(&stack)?;
    Some((
        positions[1].parse::<usize>().ok()?.checked_sub(1)?,
        positions[2].parse::<usize>().ok()?.checked_sub(1)?,
    ))
}

fn post_for_manifest(identity: &str, setup: &str, (exchange, caller): (usize, usize)) -> bool {
    let call: String = identity
        .lines()
        .skip(exchange)
        .take(6)
        .flat_map(str::split_whitespace)
        .collect();
    let post = call.replace('"', "'");
    setup.lines().nth(caller).is_some_and(|line| line.trim() == "await verifyIdentity(manifest.name);")
        && post.starts_with("awaittoken('POST',`https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${encodeURIComponent(name)}`")
}

#[allow(clippy::future_not_send)]
impl Session<'_> {
    async fn pinned_file(&self, slug: &str, sha: &str, path: &str) -> Result<String> {
        self.release_query(&[
            "api",
            &format!("repos/{slug}/contents/{path}?ref={sha}"),
            "-H",
            "Accept: application/vnd.github.raw+json",
        ])
        .await
    }

    pub(super) async fn correlate_preflight(&self, slug: &str, log: &str) -> Result<()> {
        let selected = self
            .release_selection
            .as_ref()
            .context("no selected release")?;
        let run = selected.run.as_ref().context("missing failed run")?;
        ensure!(
            first_failure(run),
            "the failed push is no longer a completed first attempt"
        );
        ensure!(skipped_publish(&selected.jobs), "no skipped publish job");
        ensure!(
            self.plan.registry == crate::Registry::Npm
                && self.values.contains_key("publisher_was_missing"),
            "no evidence that the npm publisher was missing"
        );
        let workflow = &self
            .plan
            .oidc_publisher
            .as_ref()
            .context("missing workflow")?
            .workflow;
        ensure!(
            Regex::new(r"^[\w.-]+\.ya?ml$")
                .expect("workflow")
                .is_match(workflow),
            "unknown workflow"
        );
        let positions = exchange_lines(log, slug, workflow)
            .context("unconfirmed npm exchange, repository or workflow")?;
        let sha = run["headSha"].as_str().context("unknown revision")?;
        let manifest: Value =
            serde_json::from_str(&self.pinned_file(slug, sha, "package.json").await?)?;
        let package = &self.plan.package;
        ensure!(
            manifest["name"] == package.name
                && package.version.is_some()
                && manifest["version"].as_str() == package.version.as_deref(),
            "the pinned package name or version differs"
        );
        let setup = self.pinned_file(slug, sha, "scripts/setup-npm.mjs").await?;
        let identity = self
            .pinned_file(slug, sha, "scripts/npm-identity.mjs")
            .await?;
        ensure!(
            post_for_manifest(&identity, &setup, positions),
            "the stack does not identify the npm package exchange"
        );
        let source = self
            .pinned_file(slug, sha, &format!(".github/workflows/{workflow}"))
            .await?;
        ensure!(
            source
                .split_once("run: node scripts/version-and-commit.mjs")
                .is_some_and(|(_, later)| later.contains("run: node scripts/publish-to-npm.mjs")),
            "cannot distinguish the bootstrap version from a subsequent release"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{exchange_lines, first_failure, post_for_manifest, skipped_publish, Value};
    use crate::release_runs::failed_publishing_job;

    #[test]
    fn anygram_exchange_requires_the_failed_first_attempt_and_post_site() {
        let mut fixture: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/anygram-preflight.json"
        ))
        .unwrap();
        assert!(failed_publishing_job(&fixture["jobs"]));
        assert!(skipped_publish(fixture["jobs"].as_array().unwrap()));
        assert!(!skipped_publish(fixture["retryJobs"].as_array().unwrap()));
        assert!(first_failure(&fixture["run"]));
        fixture["run"]["attempt"] = 2.into();
        assert!(!first_failure(&fixture["run"]));
        let log = fixture["log"].as_str().unwrap();
        let slug = "link-foundation/anygram";
        assert_eq!(exchange_lines(log, slug, "release.yml"), Some((31, 27)));
        assert_eq!(exchange_lines(log, slug, "other.yml"), None);
        assert_eq!(
            exchange_lines("HTTP 404 Not Found", slug, "release.yml"),
            None
        );
        let identity = "await token('GET',url);\nawait token('POST', `https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${encodeURIComponent(name)}`,";
        let setup = "await verifyIdentity(manifest.name);";
        assert!(post_for_manifest(identity, setup, (1, 0)));
        assert!(!post_for_manifest(identity, setup, (0, 0)));
    }
}
