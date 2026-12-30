//! Select one release run for both trust attachment and repository repair.

use crate::github::{GhManager, GithubGateway};
use anyhow::{bail, Result};
use serde_json::Value;

use super::{json_text, Instant, Session};
use crate::model::{SetupStep, StepKind};
use crate::registry_state::{npm_trusted, truthy, Lookup};
use crate::release_runs::{eligible_release_runs, failed_publishing_job, MAX_JOB_READS};
use crate::repository_identity::repository_slug;

#[derive(Clone)]
pub(super) struct ReleaseSelection {
    pub run: Option<Value>,
    pub publish_failure: bool,
    pub branch: String,
    pub jobs: Vec<Value>,
}

#[allow(clippy::future_not_send)] // Session includes native browser automation.
impl Session<'_> {
    pub(super) async fn wait(&mut self, step: &SetupStep) -> Result<()> {
        let url = self.expand_text(step.url.as_deref().unwrap_or_default());
        let deadline = Instant::now() + self.options.wait_timeout;
        let upload = step.id == "wait-for-registry" && self.plan.registry == crate::Registry::Npm;
        let mut interval = self.options.poll_interval;
        loop {
            if let Lookup::Found(document) = self.client.get_json(&url).await {
                if upload
                    && document["version"] != "0.0.0-stage"
                    && (document["name"] != self.plan.package.name
                        || document["version"].as_str()
                            != self.values.get("version").map(String::as_str)
                        || self
                            .values
                            .get("pack_digest")
                            .is_none_or(|hash| document["dist"]["integrity"] != hash.as_str()))
                {
                    bail!("Public npm package identity, version or integrity does not match the reviewed archive");
                }
                if (!upload || document["version"] != "0.0.0-stage")
                    && truthy(&document)
                    && (step.id != "confirm-provenance" || self.is_trusted_release(&document))
                {
                    if step.id == "confirm-provenance" {
                        self.conditions.insert("oidc-release-verified");
                    }
                    println!("  {url} is ready");
                    return Ok(());
                }
            }
            if Instant::now() > deadline {
                bail!("timed out waiting for {url}");
            }
            if upload {
                eprintln!(
                    "Waiting for npm to process {}@{}",
                    self.plan.package.name, self.values["version"]
                );
                interval = (interval * 2).min(std::time::Duration::from_secs(30));
            }
            tokio::time::sleep(interval).await;
        }
    }

    fn is_trusted_release(&self, document: &Value) -> bool {
        npm_trusted(document)
            && truthy(&document["dist"]["attestations"])
            && document["version"].as_str()
                != self.values.get("previous_version").map(String::as_str)
    }

    pub(super) async fn release_query(&self, args: &[&str]) -> Result<String> {
        let step = SetupStep::new(
            "release-lookup",
            "Read release runs",
            StepKind::Check,
            "Read default-branch release history",
        )
        .command("gh", args)
        .cwd(".");
        for attempt in 0..4 {
            let result = self.capture(&step).await?;
            let incomplete =
                args.contains(&"--json") && serde_json::from_str::<Value>(&result.stdout).is_err();
            if result.code == 0 && !incomplete {
                return Ok(result.stdout);
            }
            if attempt == 3 || (result.code != 0 && !crate::github::transient_read(&result.stderr))
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_secs(1 << attempt)).await;
        }
        bail!("GitHub release evidence unavailable. Resume monitoring the same run without dispatching.")
    }

    pub(super) async fn release_history(
        &self,
        slug: &str,
        workflow: &str,
        branch: &str,
    ) -> Result<Vec<Value>> {
        let mut runs = Vec::new();
        let file = crate::registry_state::encode_uri_component(workflow);
        let encoded = crate::registry_state::encode_uri_component(branch);
        for event in ["push", "workflow_dispatch"] {
            let endpoint = format!("repos/{slug}/actions/workflows/{file}/runs?event={event}&branch={encoded}&per_page={MAX_JOB_READS}");
            let page = GhManager
                .rest(&endpoint, self.options.repository)
                .await?
                .unwrap_or_default();
            let Some(history) = page["workflow_runs"].as_array() else {
                bail!("could not read the release workflow history");
            };
            for record in history {
                let mut run = record.clone();
                for (field, source) in [
                    ("databaseId", "id"),
                    ("headBranch", "head_branch"),
                    ("headSha", "head_sha"),
                    ("createdAt", "created_at"),
                    ("url", "html_url"),
                ] {
                    run[field] = record[source].clone();
                }
                runs.push(run);
            }
        }
        Ok(eligible_release_runs(runs, branch))
    }

    pub(super) async fn select_release_run(&mut self) -> Result<ReleaseSelection> {
        if let Some(selection) = &self.release_selection {
            return Ok(selection.clone());
        }
        let slug = repository_slug(&self.plan.repository).unwrap_or_default();
        let workflow = self
            .plan
            .oidc_publisher
            .as_ref()
            .map_or("", |publisher| publisher.workflow.as_str());
        let repo = GhManager
            .rest(&format!("repos/{slug}"), self.options.repository)
            .await?
            .unwrap_or_default();
        let branch = repo["default_branch"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        if branch.is_empty()
            || branch.starts_with('-')
            || branch
                .chars()
                .any(|character| character.is_whitespace() || character == ':')
        {
            bail!("could not determine the release workflow's default branch");
        }
        let eligible = self.release_history(&slug, workflow, &branch).await?;
        let mut selection = ReleaseSelection {
            run: eligible.first().cloned(),
            publish_failure: false,
            branch,
            jobs: Vec::new(),
        };
        for run in crate::release_runs::job_candidates(&eligible) {
            if !matches!(run["conclusion"].as_str(), Some("success" | "failure"))
                || (run["conclusion"] == "success"
                    && !eligible.iter().any(|r| r["conclusion"] == "failure"))
            {
                break;
            }
            let endpoint = format!(
                "repos/{slug}/actions/runs/{}/jobs",
                json_text(&run["databaseId"])
            );
            let mut details =
                crate::github::run_jobs(&GhManager, &endpoint, self.options.repository).await?;
            let Some(jobs) = details["jobs"].as_array_mut() else {
                break;
            };
            for job in jobs.iter_mut() {
                job["databaseId"] = job["id"].clone();
            }
            let count = jobs.len();
            if count == 0
                || crate::release_runs::published(jobs)
                || details["total_count"]
                    .as_u64()
                    .is_some_and(|n| n > count as u64)
            {
                break;
            }
            if run["conclusion"] == "failure" && failed_publishing_job(&details["jobs"]) {
                selection.run = Some(run.clone());
                selection.publish_failure = true;
                selection.jobs = details["jobs"].as_array().cloned().unwrap_or_default();
                break;
            }
        }
        self.release_selection = Some(selection.clone());
        Ok(selection)
    }

    pub(super) async fn failure_log(
        &mut self,
        step: &SetupStep,
    ) -> Result<crate::model::CommandOutput> {
        let mut logs = Vec::new();
        if let Some(selection) = &self.release_selection {
            let slug = repository_slug(&self.plan.repository).unwrap_or_default();
            if let Some(job) = selection
                .jobs
                .iter()
                .find(|job| crate::release_runs::npm_preflight(job))
            {
                self.conditions.remove("release-dispatch");
                let id = job["databaseId"]
                    .as_u64()
                    .ok_or_else(|| anyhow::anyhow!("missing preflight job ID"))?;
                let log = GhManager
                    .job_log(&slug, id, self.options.repository)
                    .await?;
                if let Err(reason) = self.correlate_preflight(&slug, &log).await {
                    self.conditions.remove("verify-release");
                    self.values
                        .insert("preflight_skipped".into(), "true".into());
                    println!("  npm preflight retry skipped because {reason}.");
                } else {
                    self.values.insert("preflight_id".into(), id.to_string());
                }
                logs.push(log);
            } else {
                for id in selection
                    .jobs
                    .iter()
                    .filter(|j| failed_publishing_job(&serde_json::json!([j])))
                    .filter_map(|j| j["databaseId"].as_u64())
                    .take(4)
                {
                    logs.push(
                        GhManager
                            .job_log(&slug, id, self.options.repository)
                            .await?,
                    );
                }
            }
        }
        if logs.is_empty() {
            return self.capture(step).await;
        }
        Ok(crate::model::CommandOutput {
            code: 0,
            stdout: logs.join("\n"),
            stderr: String::new(),
            legacy_login: false,
            approval_expired: false,
        })
    }

    pub(super) async fn guard_retry(&mut self) -> Result<()> {
        let old = self
            .release_selection
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing retry selection"))?;
        let fresh = self.select_release_run().await?;
        let slug = repository_slug(&self.plan.repository).unwrap_or_default();
        let branch = crate::registry_state::encode_uri_component(&fresh.branch);
        let commit = GhManager
            .rest(
                &format!("repos/{slug}/commits/{branch}"),
                self.options.repository,
            )
            .await?
            .unwrap_or_default();
        let head = commit["sha"].as_str().unwrap_or_default();
        if !fresh.publish_failure
            || fresh.branch != old.branch
            || !old
                .run
                .as_ref()
                .zip(fresh.run.as_ref())
                .is_some_and(|(a, b)| {
                    a["databaseId"] == b["databaseId"]
                        && a["headSha"] == b["headSha"]
                        && !head.trim().is_empty()
                        && b["headSha"] == head.trim()
                })
        {
            bail!("Release superseded or default branch changed. Use setup --recover-release VERSION to verify a current release.");
        }
        Ok(())
    }

    pub(super) async fn inspect_release_run(&mut self) -> Result<()> {
        let selection = match self.select_release_run().await {
            Ok(selection) => selection,
            Err(error) => {
                eprintln!("warning: {error}");
                return Ok(());
            }
        };
        let Some(run) = selection.run else {
            println!("  The release workflow has not run yet.");
            return Ok(());
        };
        let outcome = run["conclusion"]
            .as_str()
            .filter(|text| !text.is_empty())
            .map_or_else(|| json_text(&run["status"]), str::to_owned);
        let label = if selection.publish_failure {
            "selected failed"
        } else {
            "latest"
        };
        println!(
            "  The {label} release run {outcome}: {}",
            json_text(&run["url"])
        );
        if !selection.publish_failure && run["conclusion"] == "failure" {
            println!("  Retry skipped. No eligible failed publishing job remains or publication already succeeded.");
        }
        if selection.publish_failure {
            self.values
                .insert("failed_run_id".to_owned(), json_text(&run["databaseId"]));
            self.conditions.insert("release-failed");
        }
        Ok(())
    }
}
