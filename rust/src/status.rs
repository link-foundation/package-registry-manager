//! Read-only release and registry status. No setup or sign-in is implicit.
mod providers;
pub mod web;
use super::{write_stdout, Args, Inspection, OutputFormat, Registry, RegistryClient};
use anyhow::{bail, Result};
use package_registry_manager::npm_bootstrap::blocker as npm_blocker;
use package_registry_manager::nuget_evidence::{stages, REMEDIATION};
use package_registry_manager::{repository_identity::repository_slug, Package};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
    time::Duration,
};
use tokio::time::{sleep, timeout, Instant};

#[derive(Debug, clap::Args)]
#[allow(clippy::struct_excessive_bools)]
pub struct Options {
    #[arg(long,value_parser=super::parse_registry)]
    pub registry: Vec<Registry>,
    #[arg(long)]
    pub package: Option<String>,
    #[arg(long)]
    pub workflow: Option<String>,
    #[arg(long,conflicts_with="no_release",value_parser=clap::value_parser!(u64).range(1..))]
    run: Option<u64>,
    #[arg(long, conflicts_with = "no_release")]
    wait: bool,
    #[arg(long,default_value_t=5000,value_parser=clap::value_parser!(u64).range(1..))]
    interval_ms: u64,
    #[arg(long,default_value_t=1_800_000,value_parser=clap::value_parser!(u64).range(1..))]
    timeout_ms: u64,
    #[arg(long)]
    pub(super) no_release: bool,
    #[arg(long)]
    require_published: bool,
    /// Show independent default branch jobs and their revisions.
    #[arg(long)]
    ci_health: bool,
    /// Show the provider and evidence for each setup step.
    #[arg(long)]
    capabilities: bool,
    /// Check targeted `NuGet` logs, release ancestry and public downloads.
    #[arg(long)]
    verify_release: bool,
    #[arg(long)]
    require_ready: bool,
}

static TAG: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$").unwrap()
});

use package_registry_manager::version_probe::gh;

async fn poll(
    slug: &str,
    workflow: &str,
    branch: Option<&str>,
    id: &mut Option<u64>,
    known: &mut Value,
) -> Result<Value, &'static str> {
    if id.is_none() {
        let runs = gh(&[
            "run",
            "list",
            "--repo",
            slug,
            "--workflow",
            workflow,
            "--limit",
            "50",
            "--json",
            "databaseId,attempt,headSha,event,headBranch,createdAt",
        ])
        .await?;
        let latest = runs
            .as_array()
            .ok_or("invalid workflow history")?
            .iter()
            .filter(|run| {
                let head = run["headBranch"].as_str();
                matches!(run["event"].as_str(), Some("push" | "workflow_dispatch"))
                    && (head == branch || head.is_some_and(|s| TAG.is_match(s)))
            })
            .max_by_key(|run| (run["createdAt"].as_str(), run["databaseId"].as_u64()));
        if let Some(run) = latest {
            *id = run["databaseId"].as_u64();
            *known = json!({"id":id,"attempt":run["attempt"],"head_sha":run["headSha"]});
        }
    }
    let Some(number) = id else {
        return Ok(json!({"state":"missing","run":null,"jobs":[]}));
    };
    let details = gh(&[
        "run",
        "view",
        &number.to_string(),
        "--repo",
        slug,
        "--json",
        "databaseId,attempt,status,conclusion,url,headSha,headBranch,event,createdAt,updatedAt,jobs",
    ])
    .await;
    let run = match details {
        Ok(run) if run["jobs"].as_array().is_some_and(|j| j.len() < 100) => run,
        Ok(_) | Err("temporary GitHub failure") => {
            let path = format!("repos/{slug}/actions/runs/{number}");
            let mut run = gh(&["api", &path]).await?;
            *known = json!({"id":number,"attempt":run["run_attempt"],"head_sha":run["head_sha"]});
            let endpoint = run["run_attempt"].as_u64().map_or_else(
                || format!("{path}/jobs"),
                |n| format!("{path}/attempts/{n}/jobs"),
            );
            run["jobs"] = package_registry_manager::github::run_jobs(
                &package_registry_manager::github::GhManager,
                &endpoint,
                std::path::Path::new("."),
            )
            .await
            .map_err(|_| "incomplete release job evidence")?["jobs"]
                .take();
            for (to, from) in [
                ("databaseId", "id"),
                ("attempt", "run_attempt"),
                ("headSha", "head_sha"),
                ("headBranch", "head_branch"),
                ("url", "html_url"),
            ] {
                run[to] = run[from].clone();
            }
            run
        }
        Err(e) => return Err(e),
    };
    let state = match (run["status"].as_str(), run["conclusion"].as_str()) {
        (None, _) => return Err("invalid release run"),
        (Some("completed"), Some("success")) => "succeeded",
        (
            Some("completed"),
            Some("failure" | "cancelled" | "timed_out" | "startup_failure" | "action_required"),
        ) => "failed",
        (Some("completed"), _) => "completed",
        _ => "running",
    };
    let mut jobs = run["jobs"].as_array().cloned().unwrap_or_default();
    for job in &mut jobs {
        if job["databaseId"].is_number() {
            job["id"] = job["databaseId"].clone();
        }
        job["failed_steps"] = json!(job["steps"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|step| step["conclusion"] == "failure")
            .map(|step| &step["name"])
            .collect::<Vec<_>>());
    }
    let failed: Vec<_> = jobs
        .iter()
        .filter(|job| job["conclusion"] == "failure")
        .collect();
    let active: Vec<_> = jobs
        .iter()
        .filter(|job| job["status"] != "completed")
        .collect();
    Ok(json!({
        "state": state,
        "run": {
            "id": number, "attempt":run["attempt"], "status": run["status"], "conclusion": run["conclusion"],
            "url": run["url"], "head_branch": run["headBranch"], "head_sha": run["headSha"],
            "event": run["event"], "created_at": run["createdAt"], "updated_at": run["updatedAt"]
        },
        "version": run["headBranch"].as_str().filter(|s| TAG.is_match(s)).map(|s| s.trim_start_matches('v')),
        "publish_failure":package_registry_manager::release_runs::failed_publishing_job(&run["jobs"]), "jobs": jobs, "job_count": jobs.len(), "failed_jobs": failed,
        "active_jobs": active, "completed_job_count": jobs.len() - active.len()
    }))
}

impl Options {
    pub fn validate(&self, args: &Args) -> Result<()> {
        if args
            .container
            .tag
            .as_ref()
            .is_some_and(|tag| tag.trim().is_empty())
        {
            bail!("--container-tag requires a nonempty tag");
        }
        let account = args.org.is_some() || args.user.is_some();
        if args.offline && (account || self.wait || self.run.is_some()) {
            bail!("offline status requires a local checkout without --wait or --run");
        }
        if account && (self.wait || self.run.is_some()) {
            bail!("account status does not support --run or --wait");
        }
        Ok(())
    }
    pub fn select(&self, inspection: &mut Inspection, container_tag: Option<&str>) {
        inspection.packages.retain(|item| {
            (self.registry.is_empty() || self.registry.contains(&item.registry))
                && self.package.as_ref().is_none_or(|name| name == &item.name)
        });
        if let Some(tag) = container_tag {
            for item in &mut inspection.packages {
                if matches!(item.registry, Registry::DockerHub | Registry::Ghcr) {
                    item.version = Some(tag.to_owned());
                    item.audit
                        .insert("version_source".into(), json!("--container-tag"));
                }
            }
        }
        if let Some(file) = &self.workflow {
            for item in &mut inspection.packages {
                if item.workflow_candidates.contains(file) {
                    item.workflow = Some(file.clone());
                }
            }
        }
    }
    async fn release(
        &self,
        slug: &str,
        workflow: &str,
        branch: Option<&str>,
        verbose: bool,
    ) -> Value {
        let start = Instant::now();
        let mut id = self.run;
        let mut record = json!({"run":null,"jobs":[]});
        let mut delay = self.interval_ms;
        let mut failures = 0;
        loop {
            let remaining = Duration::from_millis(self.timeout_ms).saturating_sub(start.elapsed());
            if remaining.is_zero() {
                record["wait_timeout"] = json!(true);
                break;
            }
            let result = timeout(
                remaining,
                poll(slug, workflow, branch, &mut id, &mut record["run"]),
            )
            .await
            .unwrap_or(Err("temporary GitHub failure"));
            let retry = match result {
                Ok(data) => {
                    failures = 0;
                    delay = if data["run"]["status"] == "queued"
                        && data["run"] == record["run"]
                        && data["job_count"] == record["job_count"]
                    {
                        delay
                            .saturating_mul(2)
                            .min(self.interval_ms.saturating_mul(16))
                    } else {
                        self.interval_ms
                    };
                    record = data;
                    record["state"] == "missing" || record["state"] == "running"
                }
                Err(message) => {
                    failures += 1;
                    if record["run"].is_null() && id.is_some() {
                        record["run"] = json!({"id":id});
                    }
                    record["job_count"] = Value::Null;
                    record["state"] = json!("unavailable");
                    record["error"] = json!(message);
                    delay = delay
                        .saturating_mul(2)
                        .min(self.interval_ms.saturating_mul(16));
                    failures < 4 && message == "temporary GitHub failure"
                }
            };
            if verbose {
                eprintln!("status {workflow} {}", record["state"]);
            }
            if !self.wait || !retry {
                break;
            }
            sleep(
                Duration::from_millis(delay)
                    .min(Duration::from_millis(self.timeout_ms).saturating_sub(start.elapsed())),
            )
            .await;
        }
        record["workflow"] = json!(workflow);
        record["default_branch"] = json!(branch);
        record
    }

    pub async fn report(
        &self,
        args: &Args,
        inspection: &Inspection,
        branch: Option<&str>,
        client: &RegistryClient,
    ) -> Result<Value> {
        let slug = repository_slug(&inspection.repository);
        let workflows: BTreeSet<_> = inspection
            .packages
            .iter()
            .filter(|p| !excluded(p) || (p.registry == Registry::Npm && p.publishable))
            .filter_map(|p| self.workflow.as_ref().or(p.workflow.as_ref()))
            .collect();
        if self.run.is_some() && workflows.len() > 1 {
            bail!("--run requires one publishing workflow");
        }
        let skipped = args.offline || self.no_release;
        let mut branch = branch.map(str::to_owned);
        if !skipped && branch.is_none() && self.run.is_none() && !workflows.is_empty() {
            if let Some(name) = &slug {
                branch = gh(&["api", &format!("repos/{name}")])
                    .await
                    .ok()
                    .and_then(|repo| repo["default_branch"].as_str().map(str::to_owned));
            }
        }
        let mut releases = Vec::new();
        for file in workflows {
            let mut release = if skipped {
                json!({"state":"skipped","workflow":file,"run":null,"jobs":[]})
            } else if branch.is_none() && self.run.is_none() {
                json!({"state":"unavailable","workflow":file,"error":"cannot resolve the default branch. Check the GitHub origin and permissions"})
            } else if let Some(name) = &slug {
                self.release(name, file, branch.as_deref(), args.verbose)
                    .await
            } else {
                json!({"state":"unavailable","workflow":file,"error":"repository has no GitHub origin"})
            };
            if let Some(name) = slug.as_deref().filter(|_| self.wait && !skipped) {
                providers::resolve_versions(&mut release, &inspection.packages, name).await;
            }
            releases.push(release);
        }
        let mut packages = Vec::new();
        let mut refreshed = BTreeMap::new();
        let mut variables = BTreeMap::new();
        for item in &inspection.packages {
            let release = releases
                .iter()
                .find(|r| r["workflow"].as_str() == item.workflow.as_deref())
                .unwrap_or(&Value::Null);
            let by_name = release["npm_versions"].is_object();
            let target = if by_name {
                if item.registry == Registry::Npm {
                    release["npm_versions"][&item.name].as_str()
                } else {
                    None
                }
            } else {
                release["version"].as_str()
            };
            let mut expected = target.map(str::to_owned).or_else(|| item.version.clone());
            if item
                .audit
                .get("version_source")
                .is_some_and(|source| source == "--container-tag")
            {
                expected.clone_from(&item.version);
            }
            if item.registry == Registry::GoModules {
                if let Some(version) = &mut expected {
                    if !version.starts_with('v') {
                        version.insert(0, 'v');
                    }
                }
            }
            let mut updated = item.clone();
            let mut present = item
                .audit
                .get("manifest_version_exists")
                .and_then(Value::as_bool)
                .or_else(|| {
                    (item.exists_on_registry == Some(false) && item.registry != Registry::DockerHub)
                        .then_some(false)
                });
            if !args.offline
                && !excluded(item)
                && expected.is_some()
                && (expected != item.version
                    || matches!(item.registry, Registry::Ghcr | Registry::Swiftpm)
                    || (providers::supplemental(item.registry)
                        && item.exists_on_registry == Some(true))
                    || (self.wait && release["state"] == "succeeded"))
            {
                let key = (
                    item.registry,
                    item.name.clone(),
                    expected.clone(),
                    item.audit
                        .get("distribution_repository")
                        .and_then(Value::as_str),
                );
                let (seen, state) = match refreshed.entry(key) {
                    std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::btree_map::Entry::Vacant(slot) => {
                        let mut probe = item.clone();
                        probe.version.clone_from(&expected);
                        let mut delays = [500, 1500].into_iter();
                        let state = loop {
                            let fresh =
                                RegistryClient::new(client.endpoints().clone(), client.verbose());
                            let state =
                                Box::pin(providers::probe(&fresh, &probe, slug.as_deref())).await;
                            present = state
                                .audit
                                .get("manifest_version_exists")
                                .and_then(Value::as_bool)
                                .or_else(|| {
                                    (state.exists == Some(false)
                                        && item.registry != Registry::DockerHub)
                                        .then_some(false)
                                });
                            if !self.wait
                                || release["state"] != "succeeded"
                                || (present != Some(false)
                                    && !(item.registry == Registry::Npm
                                        && state.version.is_some()
                                        && state.version != expected))
                            {
                                break state;
                            }
                            let Some(ms) = delays.next() else {
                                break state;
                            };
                            sleep(Duration::from_millis(ms)).await;
                        };
                        slot.insert((present, state))
                    }
                };
                present = *seen;
                if self.wait && release["state"] == "succeeded" {
                    updated.trusted_publishing = if item.registry == Registry::Npm {
                        state.audit.get("version_trusted").and_then(Value::as_bool)
                    } else {
                        state.trusted
                    };
                    for key in [
                        "latest_version",
                        "version_commit",
                        "version_provenance",
                        "version_publisher",
                        "version_trusted",
                    ] {
                        updated.audit.remove(key);
                        if let Some(value) = state.audit.get(key) {
                            updated.audit.insert(key.into(), value.clone());
                        }
                    }
                }
                if expected == item.version || providers::supplemental(item.registry) {
                    updated.exists_on_registry = state.exists;
                    updated.registry_http_status = state.registry_http_status;
                    for key in [
                        "manifest_version_exists",
                        "version_state",
                        "version_evidence_url",
                        "latest_version",
                        "registry_state_reason",
                    ] {
                        updated.audit.remove(key);
                    }
                    updated.audit.extend(state.audit.clone());
                }
            }
            if by_name && item.registry == Registry::Npm && target.is_none() {
                present = None;
                updated.trusted_publishing = None;
                for key in [
                    "version_commit",
                    "version_provenance",
                    "version_publisher",
                    "version_trusted",
                ] {
                    updated.audit.remove(key);
                }
                updated.audit.insert("registry_state_reason".into(),json!("No exact npm publication in this run. Check the successful publishing job log."));
            }
            if !skipped && item.authentication_gate.is_some() && !excluded(item) {
                if let Some(name) = &slug {
                    let state = providers::gate_state(&mut updated, name, &mut variables)
                        .await
                        .unwrap_or("unknown");
                    updated
                        .warnings
                        .retain(|s| !s.starts_with("publishing selects OIDC only"));
                    updated.audit.insert("gate_state".into(), json!(state));
                }
            }
            if !args.offline
                && item.registry == Registry::NuGet
                && !excluded(item)
                && (authentication_blocked(item, release)
                    || stages(release["jobs"].as_array().map_or(&[], Vec::as_slice), "")
                        ["package_verify"]
                        == "failure")
            {
                if let Some(name) = &slug {
                    let state = providers::nuget_user(
                        &updated,
                        name,
                        std::path::Path::new(&inspection.repository.root),
                    )
                    .await;
                    updated
                        .audit
                        .insert("nuget_user_state".into(), json!(state));
                }
            }
            if !args.offline
                && item.registry == Registry::Npm
                && item.exists_on_registry == Some(false)
            {
                if let Some(reason) =
                    npm_blocker(item, &inspection.repository, item.workflow.as_deref(), None)
                {
                    updated
                        .audit
                        .insert("release_blocker".into(), reason.into());
                }
            }
            packages.push(package_status(
                &updated,
                expected.as_deref(),
                present,
                release,
            ));
        }
        if let Some(slug) = slug.as_deref().filter(|_| !skipped) {
            providers::distribution_evidence(
                &inspection.repository.root,
                slug,
                &mut packages,
                &releases,
            )
            .await;
        }
        let first = releases.first().cloned().unwrap_or_else(|| {
            json!({"state": if skipped { "skipped" } else { "unavailable" },
                "workflow": null, "run": null, "jobs": []})
        });
        let mut report = json!({
            "schema_version": 1, "repository": {"root": inspection.repository.root, "name": slug},
            "packages": packages, "release": first, "releases": releases
        });
        if !skipped && !packages.is_empty() {
            let failed = releases
                .iter()
                .filter(|r| r["run"]["conclusion"] == "failure")
                .filter_map(|r| r["run"]["id"].as_u64())
                .collect();
            let selected = releases
                .iter()
                .filter_map(|r| r["workflow"].as_str())
                .collect();
            report["branch_protection"] = Box::pin(crate::branch_audit::audit(
                inspection,
                branch.as_deref(),
                selected,
                failed,
            ))
            .await;
        }
        summarize(&mut report, &packages, false);
        if self.capabilities
            || self.registry.contains(&Registry::Conan)
            || std::env::var_os("JF_URL").is_some()
            || self.ci_health
            || self.registry.is_empty()
        {
            let online = self.capabilities && !args.offline && slug.is_some();
            let input = json!({"operation":"describe","slug":slug.as_ref().filter(|_| !args.offline),"discoverTenant":!args.offline,"root":std::path::absolute(&inspection.repository.root)?,"registries":self.registry,"packages":packages,"capabilities":self.capabilities});
            let result = package_registry_manager::provider_driver::run(input, online).await;
            if self.capabilities || self.registry.contains(&Registry::Conan) || result.is_ok() {
                for (key, value) in result?.as_object().into_iter().flatten() {
                    report[key] = value.clone();
                }
            }
        }
        if let Some(name) = slug.filter(|_| {
            !args.offline
                && (self.ci_health
                    || self.verify_release
                    || packages.iter().any(|p| p.get("token_fallbacks").is_some()))
        }) {
            let input = json!({"operation":"status","slug":name,"report":report,"health":self.ci_health,"verify":self.verify_release && !self.no_release,"runId":self.run});
            if let Ok(result) = package_registry_manager::provider_driver::run(input, true).await {
                report = result;
            } else if self.ci_health {
                report["ci_health"] = json!({"state":"unavailable"});
            }
        }
        Ok(report)
    }
    pub fn output(&self, report: &Value, format: OutputFormat) -> Result<()> {
        match format {
            OutputFormat::Json => {
                write_stdout(&format!("{}\n", serde_json::to_string_pretty(report)?))?;
            }
            OutputFormat::Text => {
                if let Some(repos) = report["repositories"].as_array() {
                    for repo in repos {
                        render(repo)?;
                    }
                } else {
                    render(report)?;
                }
            }
        }
        if (self.run.is_some()
            && report["releases"].as_array().is_none_or(|runs| {
                runs.is_empty()
                    || runs
                        .iter()
                        .any(|r| r["state"] == "unavailable" || r["run"].is_null())
            }))
            || (self.require_ready && report["readiness"]["ok"] != true)
            || (self.require_published && report["summary"]["ok"] != true)
            || (self.wait
                && report["releases"].as_array().is_none_or(|runs| {
                    runs.is_empty()
                        || runs
                            .iter()
                            .any(|r| r["state"] != "succeeded" || r["wait_timeout"] == true)
                }))
        {
            bail!("status requirements were not met");
        }
        Ok(())
    }
}

fn excluded(item: &Package) -> bool {
    !item.publishable
        || !item.repository_mismatches.is_empty()
        || item.audit.get("template_manifest") == Some(&Value::Bool(true))
        || item
            .audit
            .get("identity_conflicts")
            .and_then(Value::as_array)
            .is_some_and(|v| !v.is_empty())
}

fn authentication_blocked(item: &Package, release: &Value) -> bool {
    if item.registry != Registry::NuGet {
        return false;
    }
    let evidence = stages(release["jobs"].as_array().map_or(&[], Vec::as_slice), "");
    evidence["package_verify"] != "failure"
        && (evidence["exchange"] == "failure" || evidence["authentication"] == "failure")
}

fn job_state(item: &Package, release: &Value) -> Option<&'static str> {
    if release["state"] == "unavailable" {
        return None;
    }
    if item.registry == Registry::Npm && release["npm_versions"][&item.name].is_string() {
        return Some("succeeded");
    }
    let Some(jobs) = release["jobs"].as_array().filter(|jobs| !jobs.is_empty()) else {
        return match release["state"].as_str() {
            Some("succeeded") => Some("succeeded"),
            Some("running") => Some("running"),
            Some("failed") => Some("failed"),
            _ => None,
        };
    };
    if authentication_blocked(item, release)
        || (item.registry == Registry::NuGet && stages(jobs, "")["package_verify"] == "failure")
    {
        return Some("failed");
    }
    let mut result = "unknown";
    for job in jobs {
        let Some(name) = job["name"].as_str() else {
            continue;
        };
        let actual = name.to_lowercase();
        let labels = item
            .audit
            .get("workflow_job_names")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str);
        if !item
            .workflow_jobs
            .iter()
            .map(String::as_str)
            .chain(labels)
            .any(|candidate| {
                let expected = candidate.to_lowercase();
                expected.split(" / ").count() == actual.split(" / ").count()
                    && expected
                        .split(" / ")
                        .zip(actual.split(" / "))
                        .all(|(part, label)| {
                            label == part
                                || label
                                    .strip_prefix(part)
                                    .is_some_and(|suffix| suffix.starts_with(" ("))
                        })
            })
        {
            continue;
        }
        match job["conclusion"].as_str() {
            Some("failure" | "cancelled" | "timed_out" | "startup_failure" | "action_required") => {
                return Some("failed")
            }
            Some("success") => result = "succeeded",
            _ if result != "succeeded" && job["status"] != "completed" => result = "running",
            _ => {}
        }
    }
    Some(result)
}

fn package_status(
    item: &Package,
    expected: Option<&str>,
    present: Option<bool>,
    release: &Value,
) -> Value {
    let mut row = json!(item);
    let outcome = job_state(item, release);
    let staged = row["publish_operation"] == "stage";
    let state = if !item.publishable {
        "not-publishable"
    } else if excluded(item) {
        "excluded"
    } else if row["version_state"] == "stage-placeholder" {
        "staged"
    } else if row["version_state"] == "processing" && present != Some(true) {
        "processing"
    } else {
        match (expected, present, outcome) {
            (None, _, _) | (_, None, _) => "unknown",
            (_, Some(true), _) => "published",
            (_, _, Some("running")) => "pending",
            (_, _, Some("succeeded")) if staged => "staged",
            (_, _, Some("succeeded")) => "missing",
            (_, _, Some("failed")) => "failed",
            _ => "not-published",
        }
    };
    let oidc = matches!(
        item.registry,
        Registry::Npm | Registry::CratesIo | Registry::PyPi | Registry::NuGet
    );
    let cached =
        item.publisher_settings_reason.as_deref() == Some("recently confirmed npm publisher");
    let gate = item.audit.get("gate_state").and_then(Value::as_str);
    let readiness = if item.publisher_settings_verified == Some(false)
        && !item.repository_mismatches.is_empty()
        && item
            .repository_mismatches
            .iter()
            .all(|m| m.source == "trusted publisher")
    {
        "mismatch"
    } else if excluded(item) {
        "excluded"
    } else if !oidc {
        "unsupported"
    } else if item.workflow.is_none() && !item.workflow_candidates.is_empty() {
        "unknown"
    } else if item.workflow.is_none()
        || item
            .configured_publishers
            .as_ref()
            .is_some_and(Vec::is_empty)
    {
        "missing"
    } else if item.publisher_settings_verified == Some(false) {
        "mismatch"
    } else if cached || item.publisher_settings_verified != Some(true) {
        "inaccessible"
    } else if row["nuget_preflight"]["package_verify"] == "unknown"
        || !item
            .publishing_policy
            .as_deref()
            .is_some_and(|mode| mode.contains("oidc"))
        || (item.authentication_gate.is_some()
            && !matches!(gate, Some("enabled" | "disabled" | "absent")))
    {
        "unknown"
    } else if matches!(gate, Some("disabled" | "absent")) {
        "missing"
    } else if staged {
        "staged"
    } else {
        "verified"
    };
    if let Some(state) = gate {
        row["authentication_gate"]["state"] = json!(state);
        row["authentication_gate"]["scopes"] = json!(item.audit.get("gate_scopes"));
        if let Some(obj) = row.as_object_mut() {
            obj.remove("gate_scopes");
        }
    }
    row["expected_version"] = json!(expected);
    if let Some(value) = present {
        row["expected_version_exists"] = json!(value);
    }
    row["state"] = json!(state);
    row["action"] = json!(match state {
        "published" | "not-publishable" => "none",
        "processing" => "wait for npm public integrity metadata. Do not publish again",
        "pending" => "wait for the release workflow to finish",
        "staged" => "check authenticated staging and required tests before manual review",
        "excluded" => "confirm package ownership and scope",
        _ => "check the public version and release jobs",
    });
    if authentication_blocked(item, release) {
        row["action"]=json!("NuGet authentication check failed before push. Verify the publisher and effective NUGET_USER before resuming the saved release. Push authorization is unknown.");
    }
    if release["state"] == "unavailable" && state != "published" {
        row["action"] = json!("Restore release evidence before retrying");
    }
    if item.registry == Registry::NuGet {
        if let Some(jobs) = release["jobs"].as_array().filter(|j| !j.is_empty()) {
            let evidence = stages(jobs, "");
            if evidence["package_verify"] == "failure" {
                row["action"] = json!(REMEDIATION);
            }
            row["nuget_preflight"] = evidence;
        }
    }
    let action = match readiness {
        "verified" => "none",
        "unsupported" => "check provider credentials or the release tag",
        "excluded" => "confirm package ownership and scope",
        _ => "check publisher settings and workflow permissions",
    };
    row["readiness"] = json!({"state": readiness, "workflow": item.workflow, "action": action});
    if item.registry == Registry::Npm
        && item.exists_on_registry == Some(false)
        && !matches!(state, "published" | "excluded" | "not-publishable")
    {
        row["action"] = item
            .audit
            .get("release_blocker")
            .cloned()
            .unwrap_or_else(|| {
                json!("bootstrap the first npm publication, then configure the publisher")
            });
        row["readiness"]["action"] = row["action"].clone();
        row["readiness"]["state"] = json!("missing");
    } else if state == "published" {
        let steps = release["jobs"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|j| j["steps"].as_array().into_iter().flatten())
            .filter(|s| s["conclusion"] == "failure")
            .map(|s| s["name"].as_str().unwrap_or_default().to_lowercase())
            .collect::<Vec<_>>();
        if steps.iter().any(|s| s.contains("codecov")) {
            row["action"] =
                json!("Check CODECOV_TOKEN for the failed CI prerequisite. Do not republish");
        } else if outcome == Some("failed") || steps.iter().any(|s| s.contains("trust")) {
            row["action"]=json!("Inspect historical release gates. Verify live publisher settings and use attach-only setup if missing. Do not republish");
        } else if row["latest_version"].is_string()
            && row["latest_version"] != row["expected_version"]
        {
            row["action"] = json!("Check manifest and release tag version drift. Do not republish");
        }
    }
    package_registry_manager::activation::annotate(item, &mut row, release);
    row["capabilities"] = json!({"publisher_settings":oidc,"publication":if matches!(item.registry,Registry::Swiftpm|Registry::GoModules){"tag"}else{"registry"}});
    row["workflow_intent"] = json!({"workflow":item.workflow,"policy":item.publishing_policy,"operation":row["publish_operation"].as_str().unwrap_or("direct")});
    row["registry_settings"] = json!({"verified":item.publisher_settings_verified,"source":if cached{"receipt"}else if item.configured_publishers.is_some(){"live"}else{"unknown"}});
    row["release_evidence"] = json!({"workflow":release["workflow"],"job_state": outcome.unwrap_or("unknown"),"trusted":item.trusted_publishing,"version_exists":present});
    row["release_evidence"]["run_id"] = release["run"]["id"].clone();
    row["release_evidence"]["job_ids"] = json!(release["jobs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|j| j.get("id"))
        .collect::<Vec<_>>());
    if item.registry == Registry::Npm && excluded(item) {
        row["trusted_publishing"] = Value::Null;
        row["release_evidence"]["trusted"] = Value::Null;
    }
    if item.registry == Registry::Npm && row["latest_version"].is_string() {
        row["release_evidence"]["provenance_version"] = row["latest_version"].clone();
        if row["latest_version"] != row["expected_version"] {
            row["release_evidence"]["trusted"] = Value::Null;
        }
    }
    row
}

pub fn summarize(report: &mut Value, packages: &[Value], errors: bool) {
    let mut counts = BTreeMap::new();
    for row in packages {
        *counts
            .entry(row["state"].as_str().unwrap_or("unknown"))
            .or_insert(0usize) += 1;
    }
    let total = packages.len()
        - counts.get("excluded").copied().unwrap_or_default()
        - counts.get("not-publishable").copied().unwrap_or_default();
    let verified = packages
        .iter()
        .filter(|row| row["readiness"]["state"] == "verified")
        .count();
    report["summary"] = json!(counts);
    report["summary"]["total"] = json!(packages.len());
    report["summary"]["publishable"] = json!(total);
    report["summary"]["ok"] =
        json!(!errors && total > 0 && counts.get("published") == Some(&total));
    let targets = packages
        .iter()
        .filter(|row| row["readiness"]["state"] != "excluded")
        .count();
    report["readiness"] =
        json!({"total":targets,"verified":verified,"ok":!errors&&targets>0&&verified==targets});
}

fn render(report: &Value) -> Result<()> {
    write_stdout(&format!("Repository {}\n", report["repository"]["root"]))?;
    for key in ["provider_capabilities", "integrations"] {
        for item in report[key].as_array().into_iter().flatten() {
            write_stdout(&format!("{item}\n"))?;
        }
    }
    if let Some(health) = report.get("ci_health") {
        write_stdout(&format!("Branch CI {health}\n"))?;
    }
    if let Some(summary) = report["branch_protection"]["summary"].as_str() {
        write_stdout(&format!("{summary}\n"))?;
    }
    for run in report["releases"].as_array().into_iter().flatten() {
        write_stdout(&format!(
            "Release {} {} {}\n",
            run["workflow"],
            run["state"],
            run["error"].as_str().unwrap_or("")
        ))?;
        for job in run["jobs"].as_array().into_iter().flatten() {
            write_stdout(&format!(
                "  {} {} {}\n",
                job["name"], job["status"], job["conclusion"]
            ))?;
        }
    }
    for row in report["packages"].as_array().into_iter().flatten() {
        if let Some(proof) = row["release_evidence"].get("artifact") {
            write_stdout(&format!("  NuGet artifact {proof}\n"))?;
        }
        write_stdout(&format!(
            "{} {} {} {} publisher {}\n",
            row["registry"],
            row["name"],
            row["expected_version"],
            row["state"],
            row["readiness"]["state"]
        ))?;
        if let Some(action) = row["readiness"]["action"].as_str().filter(|a| *a != "none") {
            write_stdout(&format!("  publisher next: {action}\n"))?;
        }
        for f in row["token_fallbacks"].as_array().into_iter().flatten() {
            let field = |key: &str| f[key].as_str().unwrap_or("unknown");
            write_stdout(&format!(
                "  {}/{}: {} fallback {}, selected method: {}\n",
                field("workflow"),
                field("job"),
                field("secret"),
                field("availability"),
                field("selected_method")
            ))?;
        }
        if let Some(method) = row["authentication_gate"]["selected_method"].as_str() {
            write_stdout(&format!("  authentication: {method}\n"))?;
        }
        for e in row["authentication_evidence"]
            .as_array()
            .into_iter()
            .flatten()
        {
            write_stdout(&format!(
                "  {} exchange {}, upload {}\n",
                e["job"], e["exchange"], e["upload"]
            ))?;
        }
        if row["registry"] == "nuget" {
            if let Some(action) = row["action"].as_str().filter(|s| *s != "none") {
                write_stdout(&format!("  next: {action}\n"))?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
