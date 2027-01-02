use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::auth_urls::{resolve_program, CommandOutput};
use crate::automation::Automation;
use crate::browser_options::BrowserOptions;
use crate::flows::CLEANUP_CONDITIONS;
use crate::model::Registry;
use crate::model::{CommandSpec, SetupPlan, SetupStep, StepKind};
use crate::npm_package::{
    lists_trusted_publisher, rejected_for, report_pack_warnings, trust_created,
};
use crate::pages::{pages_change_warning, report_pages, PagesState, PAGES_CHANGES};
use crate::plan::package_directory;
use crate::registry_state::{Endpoints, RegistryClient};
use crate::tokens::{
    cargo_home, read_cargo_token, report_token_secrets, TokenState, CRATES_TOKENS_URL,
};
use anyhow::{anyhow, bail, Context, Result};
use command_stream::StreamingRunner;
use regex::Regex;
use serde_json::Value;

mod batch;
mod bootstrap_session;
mod browser_session;
mod central_namespace;
mod central_packagist_session;
mod checks;
mod container_session;
mod crate_validation;
mod crates_session;
mod credential_session;
mod distribution_channel;
mod generated_artifact;
mod migration_cleanup;
mod npm_bootstrap;
mod npm_preflight;
pub(crate) mod npm_settings;
mod nuget_ci;
mod nuget_session;
mod output;
mod pack_session;
mod packagist_session;
mod process_session;
mod publisher_session;
mod release_session;
mod repository_session;
pub use repository_session::PYPI_PUBLISHERS_SCRIPT;
mod stage_receipt;
mod token_inventory;
pub use batch::{execute_plan, execute_plans, execute_plans_with, execute_plans_with_output};
pub use npm_settings::{npm_publisher_session, verify_npm_publishers};
pub use nuget_ci::{required_jobs, unmet_jobs};
pub use output::render;
pub(crate) use output::{is_yes, prompt};
use output::{json_list, json_text};

pub use crate::profile::default_browser_profile;
pub use token_inventory::read_account_token_inventory;

const PREFILLED_FORMS: [&str; 2] = ["configure-trusted-publisher", "create-pending-publisher"];
const INTERACTIVE_CHECKS: [&str; 2] = ["check-trust", "verify-trusted-publisher"];
/// Checks whose failure is an answer, so their output is not echoed.
const QUIET_CHECKS: [&str; 2] = ["check-sign-in", "check-pages"];

/// Where `--browser` opens URLs that need no automation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, clap::ValueEnum)]
pub enum BrowserMode {
    /// The user's default browser, where they are usually already signed in.
    #[default]
    Default,
    /// The dedicated automation profile, as for form filling.
    Automated,
}

/// Options for [`execute_plan`].
#[derive(Clone)]
#[allow(clippy::struct_excessive_bools)] // These booleans mirror independent CLI switches.
pub struct ExecuteOptions<'a> {
    pub repository: &'a Path,
    /// Where sign-in and approval URLs open.
    pub browser: BrowserMode,
    /// Dedicated automation profile, used to fill forms.
    pub browser_profile: &'a Path,
    /// How the automated browser launches or attaches.
    pub browser_options: &'a BrowserOptions,
    pub execute: bool,
    pub yes: bool,
    pub no_browser: bool,
    /// Application that opens sign-in and approval links instead of the
    /// default browser (`--open-with`).
    pub open_with: Option<&'a str>,
    /// Keep the npm session after setup instead of signing out (`--keep-session`).
    pub keep_session: bool,
    /// Opt in to verified unused token secret cleanup.
    pub delete_token_secrets: bool,
    pub verbose: bool,
    /// Caller-selected registry secret naming template.
    pub secret_name: Option<&'a str>,
    /// Disable browser protocol tracing while credentials may be in memory.
    pub quiet_browser: bool,
    /// Continue account setup after an individual repository fails.
    pub repository_batch: bool,
    /// Selected repositories sharing each registry/secret name during account setup.
    pub secret_repositories: Option<&'a BTreeMap<String, Vec<String>>>,
    /// Registry API base URLs for lookups and polling.
    pub endpoints: Endpoints,
    /// Delay between registry polls.
    pub poll_interval: Duration,
    /// How long to wait for the registry before failing.
    pub wait_timeout: Duration,
}

struct Session<'a> {
    plan: &'a SetupPlan,
    options: &'a ExecuteOptions<'a>,
    client: RegistryClient,
    conditions: BTreeSet<&'static str>,
    values: BTreeMap<String, String>,
    token_secrets: Vec<String>,
    release_selection: Option<release_session::ReleaseSelection>,
    browser: Option<Automation>,
    browser_headless: bool,
    secret_list: Option<CommandOutput>,
    domains: Vec<&'static str>,
    temporary: Option<tempfile::TempDir>,
    imported_profiles: Vec<tempfile::TempDir>,
    recovery_steps: Vec<SetupStep>,
    shim: Option<(tempfile::TempDir, PathBuf)>,
    /// The default browser's name, when detected.
    browser_name: Option<&'static str>,
    /// Whether the default browser was already looked up.
    browser_detected: bool,
    /// Structured results of the generated Central/Packagist/SwiftPM steps.
    step_results: Vec<Value>,
    central_packages: Value,
    central_namespaces: BTreeMap<String, Value>,
    central_pairs: std::collections::BTreeMap<(String, Vec<String>), Value>,
    packagist_results: Vec<Value>,
    /// Generated-step results without evidence; setup stays incomplete.
    incomplete: Vec<Value>,
    /// A generated step returned a structured stop.
    stopped: bool,
}

#[allow(clippy::future_not_send)] // Browser Commander's native CDP adapter is intentionally !Sync.
impl<'a> Session<'a> {
    fn new(plan: &'a SetupPlan, options: &'a ExecuteOptions<'a>) -> Self {
        let mut conditions = BTreeSet::from(["verify-release", "release-dispatch"]);
        if plan.package.exists_on_registry == Some(false) {
            conditions.insert("package-missing");
        }
        if plan.package.trusted_publishing != Some(true)
            || plan.mode == Some(crate::model::PlanMode::Repair)
        {
            conditions.insert("trust-missing");
        }
        Self {
            plan,
            options,
            client: RegistryClient::new(options.endpoints.clone(), options.verbose),
            conditions,
            values: BTreeMap::new(),
            token_secrets: Vec::new(),
            release_selection: None,
            browser: None,
            browser_headless: false,
            secret_list: None,
            domains: crate::sign_in_import::sign_in_domains(plan.registry).to_vec(),
            temporary: None,
            imported_profiles: Vec::new(),
            recovery_steps: Vec::new(),
            shim: None,
            browser_name: None,
            browser_detected: false,
            step_results: Vec::new(),
            central_namespaces: BTreeMap::new(),
            central_packages: serde_json::json!([plan.package]),
            central_pairs: std::collections::BTreeMap::new(),
            packagist_results: Vec::new(),
            incomplete: Vec::new(),
            stopped: false,
        }
    }

    fn holds(&self, condition: &str) -> bool {
        self.conditions.contains(condition)
    }

    fn toggle(&mut self, condition: &'static str, enabled: bool) {
        if enabled {
            self.conditions.insert(condition);
        } else {
            self.conditions.remove(condition);
        }
    }

    async fn run(&mut self) -> Result<()> {
        for step in &self.plan.steps {
            if !self.recovery_steps.is_empty()
                && [
                    "trigger-release",
                    "find-release-run",
                    "watch-release",
                    "wait-for-release",
                ]
                .contains(&step.id.as_str())
            {
                self.recovery_steps.push(step.clone());
                continue;
            }
            if step.when.as_deref() == Some("package-missing")
                && self.values.contains_key("resume_stage")
            {
                continue;
            }
            match step.when.as_deref() {
                // cleanup() runs these, even after a failed step.
                Some(when) if CLEANUP_CONDITIONS.contains(&when) => {}
                Some(when) if !self.holds(when) => {
                    if self.options.verbose {
                        eprintln!("skip {}: condition {when} does not hold", step.id);
                    }
                }
                _ => {
                    println!("==> {}", step.title);
                    self.run_step(step).await?;
                    if self.stopped || self.values.contains_key("manifest_pr") {
                        break;
                    }
                }
            }
        }
        Ok(())
    }

    /// Runs every cleanup step of the plan whose condition holds, including
    /// those after a step that failed (#24).
    async fn cleanup(&mut self, defer_auth: bool, close_browser: bool) -> Vec<SetupStep> {
        let mut deferred = Vec::new();
        let plan = self.plan;
        let cleanup = plan.steps.iter().filter(|step| {
            step.when
                .as_deref()
                .is_some_and(|when| CLEANUP_CONDITIONS.contains(&when))
        });
        for step in cleanup {
            if defer_auth
                && ["sign-out", "crates-sign-out"].contains(&step.id.as_str())
                && step.when.as_deref().is_some_and(|when| self.holds(when))
            {
                if step.id == "sign-out" && self.keeps_session(step) {
                    println!(
                        "Keeping the npm session for reuse; npm ends it after two hours, npm logout \
                         sooner."
                    );
                } else {
                    deferred.push(step.clone());
                }
            } else if step.id == "sign-out" && self.keeps_session(step) {
                println!(
                    "Keeping the npm session for reuse: the next run within two hours skips the \
                     sign-in while npm whoami succeeds. npm ends the session token after two \
                     hours; npm logout ends it now."
                );
            } else if step.when.as_deref().is_some_and(|when| self.holds(when)) {
                println!("==> {}", step.title);
                if central_packagist_session::handles(step) {
                    if let Err(error) = self.run_central_packagist_step(step).await {
                        eprintln!("warning: {} failed: {error:#}", step.id);
                    }
                    continue;
                }
                if step.kind == StepKind::Api {
                    if let Err(error) = self.api_step(step).await {
                        eprintln!("warning: {} failed: {error:#}", step.id);
                    }
                    continue;
                }
                match self.run_process(step, true).await {
                    Ok(result) if result.code == 0 => {}
                    Ok(result) => eprintln!("warning: {} exited with {}", step.id, result.code),
                    Err(error) => eprintln!("warning: {} failed: {error:#}", step.id),
                }
            }
        }
        if close_browser {
            if let Some(browser) = self.browser.take() {
                browser.close().await;
            }
        }
        self.temporary = None;
        self.shim = None;
        deferred
    }

    fn keeps_session(&self, step: &SetupStep) -> bool {
        (self.options.keep_session || self.holds("npm-name-refused"))
            && step.when.as_deref().is_some_and(|when| self.holds(when))
            && program(step) == "npm"
    }

    async fn run_step(&mut self, step: &SetupStep) -> Result<()> {
        if matches!(step.id.as_str(), "trigger-release" | "recover-release") {
            if self.plan.registry == Registry::MavenCentral
                && self.step_results.iter().any(|s| {
                    s["step"] == "ensure-central-credential-pair"
                        && (s["replacement"] == true
                            || s["retry"]["jobs"]
                                .as_array()
                                .is_some_and(|jobs| !jobs.is_empty()))
                })
            {
                // Pair recovery owns the retry decision, including when evidence changed.
                return Ok(());
            }
            let id = Box::pin(crate::release_recovery::trigger(
                self.plan,
                step,
                self.options,
                self.values.contains_key("memory_ready"),
            ))
            .await?;
            self.values.insert("run_id".into(), id.to_string());
            self.conditions.remove("release-dispatch");
            return Ok(());
        }
        if matches!(
            step.id.as_str(),
            "attach-trusted-publisher" | "configure-trusted-publisher"
        ) {
            self.require_npm_write().await?;
        }
        if step.id == "publish-container" {
            return self.publish_container(step).await;
        }
        if central_packagist_session::handles(step) {
            return self.run_central_packagist_step(step).await;
        }
        if step.id == "audit-distribution-channel" {
            return self.audit_distribution_channel().await;
        }
        if step.id == "prepare-generated-artifact" {
            return self.prepare_generated_artifact().await;
        }
        if step.id == "verify-nuget-release" {
            if !self.values.contains_key("draining_recovery") {
                self.recovery_steps.push(step.clone());
                return Ok(());
            }
            return self.verify_nuget_release().await;
        }
        if step.id == "configure-nuget-policy" {
            return self.configure_nuget().await;
        }
        if step.id == "cleanup-migrated-secrets" {
            return self.cleanup_migrated_secrets().await;
        }
        if [
            "check-repository-publisher",
            "verify-repository-publisher",
            "remove-old-publisher",
            "fix-manifest-repository",
        ]
        .contains(&step.id.as_str())
            || (step.id == "rerun-release"
                && self.plan.mode == Some(crate::model::PlanMode::Repair))
        {
            return self.repository_repair_step(step).await;
        }
        match step.kind {
            StepKind::Check if step.id == "check-stage-pin" => self.stage_pin(),
            StepKind::Check if step.id == "check-release-tests" => self.guard_release(),
            StepKind::Check if step.id == "verify-stage" => self.stage_request(step).await,
            StepKind::Check if step.id == "check-name-policy" => {
                if self.values.contains_key("stage_placeholder") {
                    return Ok(());
                }
                crate::npm_policy::check_name_policy_with_scope(
                    &self.plan.package.name,
                    &self
                        .options
                        .endpoints
                        .base(Registry::Npm)
                        .unwrap_or_default(),
                    self.plan.repository.github_owner.as_deref(),
                )
                .await
            }
            StepKind::Check
                if step.id == "build-package" && self.plan.registry == Registry::PyPi =>
            {
                self.build_python(step).await
            }
            StepKind::Check if step.command.is_some() => self.check(step).await,
            StepKind::Check if step.id == "verify-bins" => self.verify_bins().await,
            StepKind::Check if step.id == "verify-token-revoked" => {
                self.verify_token_revoked().await
            }
            StepKind::Check => {
                self.check_registry().await?;
                if self.plan.steps.iter().any(|s| s.id == "verify-stage") {
                    self.resume_stage()?;
                }
                Ok(())
            }
            StepKind::Command if step.id == "delete-token-secret" => {
                self.delete_token_secrets(step).await
            }
            StepKind::Command => self.command(step).await,
            StepKind::Wait => self.wait(step).await,
            StepKind::Browser => self.browser_step(step).await,
            StepKind::Api
                if matches!(
                    step.id.as_str(),
                    "manage-registry-token" | "rotate-crates-token"
                ) =>
            {
                self.setup_credential().await
            }
            StepKind::Api => self.api_step(step).await,
            StepKind::Manual => {
                if self
                    .plan
                    .package
                    .audit
                    .get("version_state")
                    .is_some_and(|s| s == "processing")
                {
                    bail!("npm is processing this version. Wait for public integrity metadata before retrying setup.");
                }
                println!("{}", step.description);
                if step.id == "confirm-oidc-cleanup" {
                    if self.holds("oidc-release-verified") {
                        return Ok(());
                    }
                    if !is_yes(&prompt("Has a new release succeeded through OIDC without a stored registry token? [y/N] ")?) {
                        bail!("a verified OIDC release is required before deleting token secrets");
                    }
                    return Ok(());
                }
                if let Some(url) = &step.url {
                    println!("  {url}");
                }
                prompt("Press Enter when this is done...").map(drop)
            }
        }
    }

    async fn check(&mut self, step: &SetupStep) -> Result<()> {
        if step.id == "inspect-release-run" {
            return self.inspect_release_run().await;
        }
        if step.id == "check-trust" && !self.values.contains_key("pending_stage") {
            if let Some(publishers) = &self.plan.package.configured_publishers {
                let found = npm_settings::has_publisher(self.plan, publishers)?;
                if publishers.is_empty() {
                    self.values
                        .insert("publisher_was_missing".into(), "true".into());
                }
                self.toggle("trust-missing", !found);
                return Ok(());
            }
        }
        let result = if step.id == "read-release-failure" {
            self.failure_log(step).await?
        } else if step.id == "audit-token-secrets" {
            if let Some(saved) = &self.secret_list {
                saved.clone()
            } else {
                let output = self.capture(step).await?;
                if output.code == 0 {
                    self.secret_list = Some(output.clone());
                }
                output
            }
        } else if step.id == "validate-package" && self.plan.registry == Registry::CratesIo {
            self.validate_crate(step).await?
        } else if INTERACTIVE_CHECKS.contains(&step.id.as_str()) {
            self.run_process(step, false).await?
        } else {
            self.capture(step).await?
        };
        let output = result.stdout.as_str();
        match step.id.as_str() {
            "check-sign-in" if result.code != 0 && self.plan.registry == Registry::Npm => {
                self.check_npm_login(step).await?;
            }
            "check-sign-in" => self.toggle("signed-out", result.code != 0),
            "check-trust" | "verify-trusted-publisher" => {
                if step.id == "check-trust"
                    && result.code == 0
                    && process_session::no_publishers(output)
                {
                    self.values
                        .insert("publisher_was_missing".into(), "true".into());
                }
                let trusted = result.code == 0
                    && if self.plan.oidc_publisher.is_some() {
                        npm_settings::has_publisher(
                            self.plan,
                            &crate::repository_identity::npm_publishers(output),
                        )?
                    } else {
                        lists_trusted_publisher(output)
                    };
                if trusted
                    && step.id == "verify-trusted-publisher"
                    && npm_settings::remember(self.plan, output, false)?
                {
                    self.values.insert("publisher_stored".into(), "true".into());
                    self.values.insert("recovery_changed".into(), "true".into());
                }
                self.toggle("trust-missing", !trusted);
                if step.id == "verify-trusted-publisher" && !trusted {
                    bail!("npm does not list a trusted publisher for the package");
                }
            }
            "check-2fa" | "verify-2fa" => self.check_two_factor(step, &result)?,
            "read-release-failure" => {
                if self.values.contains_key("preflight_skipped") {
                    return Ok(());
                }
                if self.values.contains_key("preflight_id") {
                    self.values.insert(
                        "bootstrap_names".into(),
                        serde_json::to_string(&[&self.plan.package.name])?,
                    );
                    self.conditions.insert("release-failed-publish");
                    println!("  npm OIDC exchange failed during preflight. Verify the newly attached publisher before retrying the failed job.");
                    return Ok(());
                }
                if result.code != 0 {
                    eprintln!("warning: could not read the failed release log");
                } else if !crate::bootstrap_recovery::bootstrap_for(
                    output,
                    Some((
                        &self.plan.package.name,
                        self.plan
                            .oidc_publisher
                            .as_ref()
                            .map_or("", |p| p.workflow.as_str()),
                    )),
                )
                .is_empty()
                {
                    let names = crate::bootstrap_recovery::bootstrap_for(
                        output,
                        Some((
                            &self.plan.package.name,
                            self.plan
                                .oidc_publisher
                                .as_ref()
                                .map_or("", |p| p.workflow.as_str()),
                        )),
                    );
                    if crate::bootstrap_recovery::first_publication_failure(
                        output,
                        &self.plan.package.name,
                    ) {
                        self.values
                            .insert("first_publication".into(), "true".into());
                    }
                    println!("  Bootstrap preflight requires {}; fresh existence and publisher checks are required before retry.", names.join(", "));
                    self.values
                        .insert("bootstrap_names".into(), serde_json::to_string(&names)?);
                    self.conditions.insert("release-failed-publish");
                } else if rejected_for(
                    output,
                    &self.plan.registry.to_string(),
                    &self.plan.package.name,
                ) {
                    println!(
                        "  It failed at publish: the registry rejected the workflow's trusted publishing identity (OIDC/E404/invalid-publisher). After attaching trust, its failed jobs can be re-run."
                    );
                    self.conditions.insert("release-failed-publish");
                } else {
                    println!(
                        "  It failed for another reason, so trusted publishing alone will not fix it; it is not re-run."
                    );
                }
            }
            "audit-token-secrets" => {
                if result.code == 0 {
                    self.token_secrets = report_token_secrets(output, &self.plan.package)?;
                    self.toggle("token-secret-present", !self.token_secrets.is_empty());
                } else {
                    eprintln!("warning: could not list repository secrets with gh");
                }
            }
            "check-pages" => {
                let state = report_pages(&result, &self.plan.repository);
                self.toggle("pages-missing", state == Some(PagesState::Missing));
                self.toggle("pages-legacy", state == Some(PagesState::Legacy));
            }
            "find-release-run" => {
                let runs = if result.code == 0 {
                    json_list(output)?
                } else {
                    Vec::new()
                };
                let run = runs
                    .first()
                    .ok_or_else(|| anyhow!("no release workflow run was found"))?;
                let id = match &run["databaseId"] {
                    Value::String(id) => id.clone(),
                    other => other.to_string(),
                };
                self.values.insert("run_id".to_owned(), id);
            }
            _ => {
                if result.code != 0 {
                    bail!("{} exited with status {}", program(step), result.code);
                }
            }
        }
        Ok(())
    }

    /// Delete each leftover token secret, with one confirmation each.
    async fn delete_token_secrets(&mut self, step: &SetupStep) -> Result<()> {
        self.secret_list = None;
        for name in self.token_secrets.clone() {
            self.values.insert("token_secret".to_owned(), name);
            self.command(step).await?;
        }
        Ok(())
    }

    /// Confirm that crates.io rejects the first-publish token `cargo login`
    /// stored, asking the maintainer to revoke it and re-checking up to three
    /// times.
    async fn verify_token_revoked(&self) -> Result<()> {
        let token = cargo_home(
            std::env::var_os("CARGO_HOME"),
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from),
        )
        .and_then(|directory| read_cargo_token(&directory));
        let Some(token) = token else {
            eprintln!(
                "warning: cargo holds no readable crates.io token, so its revocation cannot be verified; check {CRATES_TOKENS_URL}"
            );
            return Ok(());
        };
        let base = self
            .options
            .endpoints
            .base(Registry::CratesIo)
            .unwrap_or_default();
        for attempt in 1..=3 {
            match self.client.crates_token_state(&base, &token).await {
                Some(TokenState::Revoked) => {
                    println!("  crates.io rejects the first-publish token: it is revoked.");
                    return Ok(());
                }
                None => {
                    eprintln!(
                        "warning: crates.io gave no clear answer about the first-publish token; check that it is revoked at {CRATES_TOKENS_URL}"
                    );
                    return Ok(());
                }
                Some(TokenState::Active) if attempt < 3 => {
                    prompt(&format!(
                        "crates.io still accepts the first-publish token. Revoke it at {CRATES_TOKENS_URL}, then press Enter..."
                    ))?;
                }
                Some(TokenState::Active) => {}
            }
        }
        bail!("the first-publish token still authenticates on crates.io; revoke it at {CRATES_TOKENS_URL}")
    }

    async fn command(&mut self, step: &SetupStep) -> Result<()> {
        if step.confirm && !self.options.yes {
            let rendered = render(&self.expand(command_of(step)?));
            let answer = prompt(&format!("Run `{rendered}`? [y/N] "))?;
            if !is_yes(&answer) {
                if matches!(step.id.as_str(), "first-publish" | "stage-publish") {
                    bail!("the first publish was declined");
                }
                println!("  skipped {}", step.id);
                return Ok(());
            }
        }
        let mut pinned;
        let step = if step.id == "prepare-worktree"
            && self.plan.package.registry == crate::Registry::Npm
            && (self.plan.package.audit.contains_key("npm_build_hooks")
                || std::path::Path::new(&self.plan.repository.root)
                    .join(".git/FETCH_HEAD")
                    .is_file())
        {
            pinned = step.clone();
            if let Some(arg) = pinned.command.as_mut().and_then(|c| c.args.last_mut()) {
                *arg = pack_session::check_fetched_build(self.plan)?;
            }
            &pinned
        } else {
            step
        };
        if step.id == "prepare-worktree" {
            let temporary = tempfile::Builder::new().prefix("prm-release-").tempdir()?;
            let destination = temporary.path().to_string_lossy().into_owned();
            let worktree = temporary.path().join("worktree");
            self.values.insert(
                "worktree".to_owned(),
                worktree.to_string_lossy().into_owned(),
            );
            self.values
                .insert("pack_destination".to_owned(), destination);
            self.temporary = Some(temporary);
        }
        if step.id == "rerun-release" && self.values.contains_key("bootstrap_names") {
            if !self.values.contains_key("draining_recovery") {
                self.recovery_steps.push(step.clone());
                return Ok(());
            }
            return self.recover_bootstrap().await;
        }
        if step.id == "retry-repaired-release" {
            self.guard_retry().await?;
        }
        if step.id == "rerun-release" {
            self.guard_retry().await?;
            if let Some(run) = self
                .release_selection
                .as_ref()
                .and_then(|selection| selection.run.as_ref())
            {
                println!(
                    "  Re-running failed release jobs: {}",
                    json_text(&run["url"])
                );
            }
        }
        if step.id == "pack" {
            pack_session::prepare_build(&self.cwd(step), self.values.get("worktree"))?;
        }
        if step.id == "stage-publish" {
            return self.stage_request(step).await;
        }
        if step.id == "first-publish" {
            self.guard_release()?;
            if let Some(file) = self.values.get("tarball") {
                if self.values.get("pack_digest") != Some(&pack_session::digest(Path::new(file))?) {
                    bail!("Packed artifact SHA-512 changed before publication");
                }
            }
        }
        // Pack output is captured so npm's warnings can be reviewed.
        let result = if step.id == "pack" {
            self.capture(step).await?
        } else {
            self.run_process(step, true).await?
        };
        if result.code != 0 {
            if step.id == "first-publish"
                && crate::npm_policy::policy_refusal(&format!("{}{}", result.stderr, result.stdout))
            {
                self.conditions.insert("npm-name-refused");
                let output = format!("{}{}", result.stderr, result.stdout);
                let names = Regex::new(r"@[a-z0-9._-]+/[a-z0-9._-]+")
                    .expect("static pattern")
                    .find_iter(&output)
                    .map(|item| item.as_str().to_owned())
                    .collect::<Vec<_>>();
                let conflict = Regex::new(r"(?i)similar to existing package\s+([^\s;]+)")
                    .expect("static pattern")
                    .captures(&output)
                    .map_or_else(|| "another package".to_owned(), |caps| caps[1].to_owned());
                bail!(
                    "{}",
                    crate::npm_similarity::naming_error(
                        &self.plan.package.name,
                        &conflict,
                        &self
                            .options
                            .endpoints
                            .base(Registry::Npm)
                            .unwrap_or_default(),
                        self.plan.repository.github_owner.as_deref(),
                        &names
                    )
                    .await
                );
            }
            match step.id.as_str() {
                "attach-trusted-publisher" => {
                    eprintln!("warning: npm trust failed; falling back to the browser form");
                    self.conditions.insert("trust-cli-failed");
                    return Ok(());
                }
                id if PAGES_CHANGES.contains(&id) => {
                    eprintln!("{}", pages_change_warning(&self.plan.repository));
                    return Ok(());
                }
                _ => bail!("{} exited with status {}", program(step), result.code),
            }
        }
        match step.id.as_str() {
            "first-publish" => {
                self.values.insert("recovery_changed".into(), "true".into());
            }
            "attach-trusted-publisher"
                if trust_created(&result.stdout)
                    && npm_settings::remember(self.plan, &result.stdout, true)? =>
            {
                self.values.insert("recovery_changed".into(), "true".into());
                self.values.insert("publisher_stored".into(), "true".into());
                println!("  npm stored the trusted publisher.");

                self.conditions.remove("trust-missing");
            }
            "sign-in" => {
                self.conditions.insert("tool-signed-in");
            }
            "prepare-worktree" => {
                self.conditions.insert("worktree-created");
            }
            "pack" => {
                report_pack_warnings(&result.stderr);
                self.record_pack(&result.stdout, &self.cwd(step))?;
            }
            "rerun-release" => {
                println!("  Re-running the failed release jobs.");
                if let Some(id) = self.values.get("failed_run_id").cloned() {
                    self.values.insert("run_id".to_owned(), id);
                }
                self.conditions.remove("release-dispatch");
            }
            _ => {}
        }
        Ok(())
    }

    async fn browser_step(&mut self, step: &SetupStep) -> Result<()> {
        if step.confirm && !self.options.yes {
            println!("  {}", step.description);
            if !is_yes(&prompt(&format!("{}? [y/N] ", step.title))?) {
                bail!("the one-time first-publish token was declined; nothing was published");
            }
        }
        let fill =
            PREFILLED_FORMS.contains(&step.id.as_str()) && self.plan.oidc_publisher.is_some();
        self.open(step.url.as_deref().unwrap_or_default(), fill)
            .await?;
        if fill && self.browser.is_some() {
            self.prefill(step.id == "create-pending-publisher").await?;
            return Ok(());
        }
        prompt("Finish this step in the browser, then press Enter...")?;
        if step.id == "create-pending-publisher" {
            self.conditions.remove("trust-missing");
        }
        Ok(())
    }

    fn cwd(&self, step: &SetupStep) -> PathBuf {
        let relative = step
            .cwd
            .as_deref()
            .unwrap_or_else(|| package_directory(&self.plan.package.manifest));
        let expanded = PathBuf::from(self.expand_text(relative));
        if expanded.is_absolute() {
            expanded
        } else {
            self.options.repository.join(expanded)
        }
    }

    fn prepare(&self, step: &SetupStep) -> Result<(CommandSpec, PathBuf)> {
        let command = self.expand(command_of(step)?);
        let cwd = self.cwd(step);
        if self.options.verbose {
            eprintln!("+ (cd {} && {})", cwd.display(), render(&command));
        }
        Ok((command, cwd))
    }

    async fn capture(&self, step: &SetupStep) -> Result<CommandOutput> {
        let (command, cwd) = self.prepare(step)?;
        let result = StreamingRunner::from_argv(resolve_program(&command.program), &command.args)
            .cwd(cwd)
            .env(if matches!(command.program.as_str(), "npm" | "npx") {
                self.npm_env().into_iter().collect()
            } else {
                std::collections::HashMap::new()
            })
            .collect()
            .await
            .with_context(|| format!("failed to run {}", command.program))?;
        if self.options.verbose || (result.code != 0 && !QUIET_CHECKS.contains(&step.id.as_str())) {
            io::stdout().write_all(result.stdout.to_string().as_bytes())?;
            io::stderr().write_all(result.stderr.to_string().as_bytes())?;
        }
        Ok(CommandOutput {
            code: result.code,
            stdout: result.stdout.to_string(),
            stderr: result.stderr.to_string(),
            legacy_login: false,
            approval_expired: false,
        })
    }

    fn expand(&self, command: &CommandSpec) -> CommandSpec {
        CommandSpec {
            program: command.program.clone(),
            args: command
                .args
                .iter()
                .map(|arg| self.expand_text(arg))
                .collect(),
        }
    }

    fn expand_text(&self, text: &str) -> String {
        Regex::new(r"\{(\w+)\}")
            .expect("static pattern must compile")
            .replace_all(text, |captures: &regex::Captures<'_>| {
                self.values
                    .get(&captures[1])
                    .cloned()
                    .unwrap_or_else(|| captures[0].to_owned())
            })
            .into_owned()
    }
}

fn command_of(step: &SetupStep) -> Result<&CommandSpec> {
    step.command
        .as_ref()
        .with_context(|| format!("step {} has no command", step.id))
}

fn program(step: &SetupStep) -> &str {
    step.command
        .as_ref()
        .map_or(step.id.as_str(), |command| command.program.as_str())
}
