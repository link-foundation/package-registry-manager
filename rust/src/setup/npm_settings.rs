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

/// A permission mismatch is never a missing publisher or permission to replace it.
pub(super) fn has_publisher(
    plan: &SetupPlan,
    entries: &[PublisherIdentity],
) -> anyhow::Result<bool> {
    let Some(target) = &plan.oidc_publisher else {
        return Ok(false);
    };
    let mut found = false;
    for entry in entries {
        if crate::repository_identity::publisher_matches(entry, target) {
            ensure_current(entry)?;
            found = true;
            if crate::repository_identity::grants_match(entry, &plan.package) == Some(true) {
                return Ok(true);
            }
        }
    }
    anyhow::ensure!(!found,"Stored npm permissions differ or could not be verified. Review npm trust list before replacing this publisher.");
    Ok(false)
}

fn ensure_current(entry: &PublisherIdentity) -> anyhow::Result<()> {
    anyhow::ensure!(crate::repository_identity::npm_validation(entry)!="expired","Matching npm publisher expired. Only with authorization, recreate the exact publisher and verify the original tag within two days.");
    Ok(())
}

pub(super) fn remember(plan: &SetupPlan, output: &str, created: bool) -> anyhow::Result<bool> {
    let Some(target) = &plan.oidc_publisher else {
        return Ok(false);
    };
    let body = if created {
        output
            .lines()
            .skip_while(|line| !crate::approvals::trust_stored(line))
            .skip(1)
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        output.to_owned()
    };
    let entries = npm_publishers(&body);
    if created
        && (entries.len() != 1 || entries[0].workflow.is_none() || entries[0].permissions.is_none())
    {
        return Ok(false);
    }
    let Some(entry) = entries
        .iter()
        .find(|entry| crate::repository_identity::publisher_matches(entry, target))
    else {
        anyhow::bail!("Stored npm repository, workflow or environment differs from the requested publisher. Review npm trust list.");
    };
    ensure_current(entry)?;
    if let Some(warning) = crate::repository_identity::grant_warning(entry, &plan.package) {
        eprintln!("{warning}");
    }
    if crate::repository_identity::grants_match(entry, &plan.package) != Some(true) {
        anyhow::bail!(
            "Stored npm permissions differ from the requested publisher. Review npm trust list."
        );
    }
    if let Some(file) = receipt(&plan.package.name) {
        save(&file, &plan.package, &serde_json::to_value(entry)?);
    }
    Ok(true)
}

fn registry() -> Option<String> {
    let mut url = reqwest::Url::parse(&Endpoints::from_env().base(Registry::Npm)?).ok()?;
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_query(None);
    url.set_fragment(None);
    Some(url.as_str().trim_end_matches('/').to_owned())
}
fn save(file: &Path, package: &crate::model::Package, publisher: &serde_json::Value) {
    let value = serde_json::json!({
        "created": time::OffsetDateTime::now_utc().unix_timestamp_nanos()/1_000_000,
        "registry":registry(),"account":package.audit.get("registry_account"),
        "publisher": publisher
    });
    if let Some(dir) = file.parent() {
        if std::fs::create_dir_all(dir).is_ok() {
            let _ = std::fs::write(file, value.to_string());
        }
    }
}

pub fn recent(
    package: &mut crate::model::Package,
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
    if value["registry"].as_str() != Some(registry()?.as_str())
        || value["account"]
            != *package
                .audit
                .get("registry_account")
                .unwrap_or(&serde_json::Value::Null)
    {
        return None;
    }
    if !(0..7_200_000).contains(&age) && entry.workflow == package.workflow {
        package.publisher_settings_reason =
            Some("stale npm receipt. Refresh publisher settings with --verify-publishers".into());
    }
    let matches = (0..7_200_000).contains(&age)
        && entry.repository.eq_ignore_ascii_case(&format!(
            "{}/{}",
            repository.github_owner.as_ref()?,
            repository.github_repository.as_ref()?
        ))
        && entry.workflow == package.workflow
        && entry.environment == package.environment;
    if matches {
        package.audit.insert("publisher_receipt".into(),serde_json::json!({"created":value["created"],"age_ms":age,"registry":value["registry"],"account":value["account"]}));
    }
    matches.then_some(entry)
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
    if let Some(page) = npm_publisher_session(inspection, browser, profile, verbose, selected).await
    {
        page.close().await;
    }
}

/// Retain a single connection across npm approvals and subsequent crate reads.
#[allow(clippy::future_not_send)]
pub async fn npm_publisher_session(
    inspection: &mut Inspection,
    browser: &BrowserOptions,
    profile: &Path,
    verbose: bool,
    selected: Option<&str>,
) -> Option<crate::automation::Automation> {
    let mut shared = None;
    let mut settings = std::collections::BTreeMap::new();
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
            || (package.configured_publishers.is_some()
                && package.publisher_settings_reason.as_deref()
                    != Some("recently confirmed npm publisher"))
        {
            continue;
        }
        let entries = if let Some(entries) = settings.get(&package.name) {
            Some(Vec::clone(entries))
        } else {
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
            session.browser = shared.take();
            let mut result = session.run_process(&step, false).await;
            if result.as_ref().is_ok_and(|r| {
                r.code != 0 && (r.stderr.contains("E401") || r.stderr.contains("ENEEDAUTH"))
            }) && session.isolate_npm().is_ok()
            {
                result = session.run_process(&step, false).await;
                if result.as_ref().is_ok_and(|r| {
                    r.code != 0 && (r.stderr.contains("E401") || r.stderr.contains("ENEEDAUTH"))
                }) {
                    let login = SetupStep::new("sign-in", "Sign in to npm", StepKind::Command, "")
                        .command("npm", &["login", "--auth-type=web", "--browser=false"]);
                    if session
                        .run_process(&login, false)
                        .await
                        .is_ok_and(|r| r.code == 0)
                    {
                        result = session.run_process(&step, false).await;
                    }
                }
            }
            shared = session.browser.take();
            session.cleanup(false, true).await;
            result
                .ok()
                .filter(|r| r.code == 0)
                .and_then(|r| parse(&r.stdout))
        };
        let package = &mut inspection.packages[index];
        package.audit.remove("publisher_receipt");
        if let Some(entries) = entries {
            settings.insert(package.name.clone(), entries.clone());
            if entries.len() != 1 {
                if let Some(file) = receipt(&package.name) {
                    let _ = std::fs::remove_file(file);
                }
            }
            if let ([entry], Some(file)) = (entries.as_slice(), receipt(&package.name)) {
                save(
                    &file,
                    package,
                    &serde_json::json!({
                        "permissions":entry.permissions, "repository":entry.repository, "workflow":entry.workflow, "environment":entry.environment
                    }),
                );
            }
            package.configured_publishers = Some(entries);
            package.publisher_settings_reason = None;
            let urls = package.manifest_urls.clone();
            compare_repositories(package, &inspection.repository, &urls);
            verify_publisher_settings(package, &inspection.repository);
        } else {
            package.configured_publishers = None;
            package.publisher_settings_verified = None;
            package.publisher_settings_reason = Some(
                "npm settings unavailable; check npm login and approve the browser request".into(),
            );
        }
    }
    shared
}

pub fn parse(output: &str) -> Option<Vec<PublisherIdentity>> {
    let parsed = npm_publishers(output);
    let lower = output.to_lowercase();
    (!parsed.is_empty()
        || output.trim() == "[]"
        || lower.contains("no trusted publisher")
        || lower.contains("no trust configurations found"))
    .then_some(parsed)
}

#[allow(clippy::future_not_send)]
impl Session<'_> {
    pub(super) fn npm_env(&self) -> std::collections::BTreeMap<String, String> {
        let Some(path) = self.values.get("npm_config") else {
            return std::collections::BTreeMap::new();
        };
        std::collections::BTreeMap::from([
            ("NPM_CONFIG_USERCONFIG".into(), path.clone()),
            (
                "NPM_CONFIG_REGISTRY".into(),
                "https://registry.npmjs.org/".into(),
            ),
        ])
    }

    fn isolate_npm(&mut self) -> anyhow::Result<()> {
        let dir = crate::profile::default_browser_profile()?
            .parent()
            .ok_or_else(|| anyhow::anyhow!("missing state directory"))?
            .join("npm-session");
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir)?;
        self.values.insert(
            "npm_config".into(),
            dir.join("npmrc").to_string_lossy().into_owned(),
        );
        Ok(())
    }

    pub(super) async fn check_npm_login(&mut self, step: &SetupStep) -> anyhow::Result<()> {
        self.isolate_npm()?;
        let file = &self.values["npm_config"];
        let signed_in = Path::new(file).is_file() && self.capture(step).await?.code == 0;
        self.toggle("signed-out", !signed_in);
        Ok(())
    }

    pub(super) async fn require_npm_write(&self) -> anyhow::Result<()> {
        if self.plan.registry != Registry::Npm || self.holds("package-missing") {
            return Ok(());
        }
        let query = |args: &[&str]| {
            SetupStep::new("check-sign-in", "Check npm access", StepKind::Check, "")
                .command("npm", args)
        };
        let result = self.capture(&query(&["whoami", "--browser=false"])).await?;
        let user = result.stdout.trim();
        if result.code != 0 || user.is_empty() {
            anyhow::bail!("npm identity unknown. Sign in before changing publisher settings.")
        }
        let name = &self.plan.package.name;
        let access = self
            .capture(&query(&["access", "list", "collaborators", name, "--json"]))
            .await?;
        if let Some(grants) =
            serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&access.stdout)
                .ok()
                .filter(|_| access.code == 0)
        {
            if matches!(
                grants.get(user).and_then(serde_json::Value::as_str),
                Some("write" | "read-write")
            ) {
                return Ok(());
            }
            anyhow::bail!(
                "npm account {user} lacks write access to {name}. Check team membership."
            );
        }
        if !self
            .values
            .get("npm_owners")
            .is_some_and(|owners| owners.lines().any(|owner| owner == user))
        {
            anyhow::bail!(
                "npm write access unknown. Check npm access list collaborators before continuing."
            );
        }
        Ok(())
    }
}
