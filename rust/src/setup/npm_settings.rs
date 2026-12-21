//! Read npm settings through setup's existing browser approval session.
use super::{
    BrowserMode, BrowserOptions, Duration, Endpoints, ExecuteOptions, Path, Session, SetupPlan,
    SetupStep, StepKind,
};
use crate::model::{Inspection, PublisherIdentity, Registry};
use crate::repository_identity::{
    compare_repositories, identity_command, npm_publishers, verify_publisher_settings,
};
use std::path::PathBuf;

fn receipt(name: &str) -> Option<PathBuf> {
    let base = crate::profile::default_browser_profile().ok()?;
    Some(base.parent()?.join("npm-trust").join(format!(
        "{}.json",
        crate::registry_state::encode_uri_component(name)
    )))
}

pub(super) fn remember(plan: &SetupPlan) {
    let (Some(target), Some(file)) = (&plan.oidc_publisher, receipt(&plan.package.name)) else {
        return;
    };
    save(
        &file,
        serde_json::json!({
            "repository":format!("{}/{}",target.organization,target.repository),
            "workflow":target.workflow,"environment":target.environment
        }),
    );
}

fn save(file: &Path, publisher: serde_json::Value) {
    let value = serde_json::json!({
        "created": time::OffsetDateTime::now_utc().unix_timestamp_nanos()/1_000_000,
        "publisher": publisher
    });
    if let Some(dir) = file.parent() {
        if std::fs::create_dir_all(dir).is_ok() {
            let _ = std::fs::write(file, value.to_string());
        }
    }
}

pub(crate) fn recent(
    package: &crate::model::Package,
    repository: &crate::model::RepositoryInfo,
) -> Option<PublisherIdentity> {
    let file = receipt(&package.name)?;
    if package.configured_publishers.is_some() {
        let _ = std::fs::remove_file(file);
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    let age = time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000
        - i128::from(value["created"].as_i64()?);
    let entry: PublisherIdentity = serde_json::from_value(value["publisher"].clone()).ok()?;
    ((0..7_200_000).contains(&age)
        && entry.repository.eq_ignore_ascii_case(&format!(
            "{}/{}",
            repository.github_owner.as_ref()?,
            repository.github_repository.as_ref()?
        ))
        && entry.workflow == package.workflow
        && entry.environment == package.environment)
        .then_some(entry)
}

/// Read unknown npm settings through the same browser approval flow as setup.
#[allow(clippy::future_not_send)]
pub async fn verify_npm_publishers(
    inspection: &mut Inspection,
    browser: &BrowserOptions,
    profile: &Path,
    verbose: bool,
    selected: Option<&str>,
) {
    let root = Path::new(&inspection.repository.root);
    let options = ExecuteOptions {
        repository: root,
        browser: BrowserMode::Automated,
        browser_profile: profile,
        browser_options: browser,
        execute: false,
        yes: false,
        no_browser: false,
        open_with: None,
        keep_session: true,
        delete_token_secrets: false,
        verbose,
        secret_name: None,
        quiet_browser: true,
        repository_batch: false,
        secret_repositories: None,
        endpoints: Endpoints::from_env(),
        poll_interval: Duration::from_secs(5),
        wait_timeout: Duration::from_mins(5),
    };
    for index in 0..inspection.packages.len() {
        let package = &inspection.packages[index];
        if package.registry != Registry::Npm
            || selected.is_some_and(|name| name != package.name)
            || package.exists_on_registry != Some(true)
            || package.configured_publishers.is_some()
        {
            continue;
        }
        let node = identity_command("node", &["--version"], root, verbose).await;
        let spec = crate::prerequisites::trust_npm_spec(node.as_deref());
        let plan = crate::plan::base_plan(inspection, package, vec![]);
        let step = SetupStep::new("check-trust", "Check npm publishing", StepKind::Check, "")
            .cwd(".")
            .command(
                "npx",
                &[
                    "-y",
                    spec,
                    "trust",
                    "list",
                    &package.name,
                    "--browser=false",
                ],
            );
        let mut session = Session::new(&plan, &options);
        let result = session.run_process(&step, false).await;
        session.cleanup(false, true).await;
        let package = &mut inspection.packages[index];
        let entries = result
            .ok()
            .filter(|r| r.code == 0)
            .and_then(|r| parse(&r.stdout));
        if let Some(entries) = entries {
            if let ([entry], Some(file)) = (entries.as_slice(), receipt(&package.name)) {
                save(
                    &file,
                    serde_json::json!({
                        "repository":entry.repository, "workflow":entry.workflow, "environment":entry.environment
                    }),
                );
            }
            package.configured_publishers = Some(entries);
            package.publisher_settings_reason = None;
            let urls = package.manifest_urls.clone();
            compare_repositories(package, &inspection.repository, &urls);
            verify_publisher_settings(package, &inspection.repository);
        } else if package.configured_publishers.is_none() {
            package.publisher_settings_reason = Some(
                "npm settings unavailable; check npm login and approve the browser request".into(),
            );
        }
    }
}

pub(crate) fn parse(output: &str) -> Option<Vec<PublisherIdentity>> {
    let parsed = npm_publishers(output);
    let lower = output.to_lowercase();
    (!parsed.is_empty()
        || output.trim() == "[]"
        || lower.contains("no trusted publisher")
        || lower.contains("no trust configurations found"))
    .then_some(parsed)
}
