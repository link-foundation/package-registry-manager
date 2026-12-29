//! `NuGet` Gallery policy setup with an exact authenticated account and fresh readback.
use super::Session;

use crate::github::{GhManager, GithubGateway};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

const URL: &str = "https://www.nuget.org/account/TrustedPublishing";
fn script(expected: &Value, create: bool) -> String {
    let source = include_str!("../nuget-page.mjs")
        .split_once("export default ")
        .expect("page function")
        .1;
    let selected = json!(std::env::var("PRM_MICROSOFT_ACCOUNT").unwrap_or_default());
    format!("({source})({expected},{create},{selected})")
}

#[allow(clippy::future_not_send)]
impl Session<'_> {
    pub(super) async fn inspect_nuget(&mut self, expected: &Value, refresh: bool) -> Result<Value> {
        self.visible_automated()
            .await?
            .navigate(URL, refresh)
            .await?;
        self.wait_for_page(
            &script(expected, false),
            |s| s["ready"] == true || s["username"].is_null() || !s["error"].is_null(),
            "Waiting for the NuGet policy page.",
            None,
        )
        .await
    }

    pub(super) async fn configure_nuget(&mut self) -> Result<()> {
        let config: Value = match std::fs::read_to_string(
            self.options
                .repository
                .join(".package-registry-manager.json"),
        ) {
            Ok(value) => serde_json::from_str(&value)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(error) => return Err(error.into()),
        };
        let publisher = self
            .plan
            .oidc_publisher
            .as_ref()
            .context("NuGet requires an explicit GitHub repository and workflow")?;
        let slug = format!("{}/{}", publisher.organization, publisher.repository);
        let output = tokio::process::Command::new("gh")
            .args(["api", &format!("repos/{slug}")])
            .current_dir(self.options.repository)
            .output()
            .await?;
        if !output.status.success() {
            bail!("cannot verify immutable GitHub repository IDs");
        }
        let repository: Value = serde_json::from_slice(&output.stdout)?;
        let mut expected = config["nuget"].clone();
        if !expected.is_object() {
            expected = json!({});
        }
        expected["organization"] = json!(publisher.organization);
        expected["repository"] = json!(publisher.repository);
        expected["workflow"] = if self
            .plan
            .package
            .audit
            .get("nuget_logins")
            .and_then(Value::as_array)
            .is_some_and(|v| !v.is_empty())
        {
            json!(publisher.workflow)
        } else {
            json!(crate::nuget_policy::workflow_identity(
                &publisher.workflow,
                &self.plan.package.workflow_callees,
                &self.plan.package.warnings
            )?)
        };
        expected["environment"] = json!(publisher.environment);
        expected["owner_id"] = json!(repository["owner"]["id"]
            .as_u64()
            .context("missing owner ID")?
            .to_string());
        expected["repository_id"] = json!(repository["id"]
            .as_u64()
            .context("missing repository ID")?
            .to_string());
        let targets = if config["nuget"].is_null() {
            expected["suggest"] = json!(true);
            expected["package_ids"] = json!([self.plan.package.name]);
            expected["version"] = self
                .plan
                .package
                .audit
                .get("latest_version")
                .filter(|v| v.is_string())
                .cloned()
                .unwrap_or_else(|| json!(self.plan.package.version));
            vec![expected]
        } else {
            crate::nuget_policy::targets(&expected, &config["nuget"], &self.plan.package)?
        };
        self.values.remove("memory_ready");
        for target in targets {
            self.configure_target(&config, &slug, &target).await?;
        }
        Ok(())
    }

    #[allow(clippy::future_not_send)]
    async fn configure_target(
        &mut self,
        config: &Value,
        slug: &str,
        expected: &Value,
    ) -> Result<()> {
        let suggest = expected["suggest"] == true;
        self.domains = crate::sign_in_import::nuget_sign_in_domains(
            config["nuget"]["sign_in_route"]
                .as_str()
                .unwrap_or(if suggest { "auto" } else { "work" }),
        )
        .to_vec();
        let mut snapshot = self.inspect_nuget(expected, false).await?;
        let account = expected["username"].as_str().unwrap_or_default();
        if snapshot["username"].is_null() && self.options.browser_options.import.is_some() {
            let domains = self.domains.clone();
            if let Some(attempt) = self.offer_sign_in_import(&domains).await? {
                snapshot = self.inspect_nuget(expected, true).await?;
                if !snapshot["username"]
                    .as_str()
                    .is_some_and(|v| !v.is_empty() && (suggest || v.eq_ignore_ascii_case(account)))
                {
                    return Err(attempt.failure(&domains));
                }
            }
        }
        if snapshot["username"].is_null() {
            let route = config["nuget"]["sign_in_route"]
                .as_str()
                .unwrap_or(if suggest { "auto" } else { "work" });
            for attempt in 0..2 {
                snapshot = self
                    .observe_page(
                        &script(expected, false),
                        |s| {
                            !s["error"].is_null()
                                || s["username"].as_str().is_some_and(|u| {
                                    (!suggest && !u.eq_ignore_ascii_case(account))
                                        || s["ready"] == true
                                })
                        },
                        "Complete NuGet sign-in in the browser.",
                        Some(route),
                        attempt > 0,
                    )
                    .await?;
                if snapshot["rejected"] != true || attempt == 1 {
                    break;
                }
                eprintln!(
                    "Sign-in rejected. Checking NuGet once. Choose a different method if prompted."
                );
                snapshot = self.inspect_nuget(expected, true).await?;
                if !snapshot["username"].is_null() || !snapshot["error"].is_null() {
                    break;
                }
            }
        }
        if snapshot["rejected"] == true
            || snapshot["error"]
                .as_str()
                .is_some_and(|s| s.starts_with("Sign-in throttled"))
        {
            bail!(
                "Provider rejected or throttled sign-in. Wait before choosing a different method."
            );
        }
        if suggest {
            if snapshot["eligible_owners"]
                .as_array()
                .is_some_and(|v| v.len() > 1)
            {
                bail!("Eligible NuGet package owners for {}: {}. Choose package_owner in .package-registry-manager.json under nuget.policies and resume setup with the same signed-in profile. No changes made.",self.plan.package.name,snapshot["eligible_owners"]);
            }
            let mut suggestion = snapshot["suggestion"].clone();
            if suggestion.is_object() {
                suggestion["username"] = json!("<signed-in NuGet profile>");
                bail!("Review .package-registry-manager.json nuget settings for the signed-in profile (username in the Gallery account menu): {suggestion}. No changes made.");
            }
            bail!("No unique package owner verified. Configure nuget.username and package_owner explicitly. No changes made.");
        }
        if snapshot["ready"] != true
            || !snapshot["username"]
                .as_str()
                .is_some_and(|u| u.eq_ignore_ascii_case(account))
        {
            bail!("signed-in NuGet profile differs from the configured identity; policy was not changed");
        }
        if self.options.verbose {
            eprintln!("{}", json!({"native_sign_in":{"state":"signed-in"}}));
        }
        let policies = snapshot["policies"]
            .as_array()
            .context("NuGet policies unavailable")?;
        let mut policy_changed = false;
        let mut state = crate::nuget_policy::state(policies, expected, account)?;
        if matches!(
            state["status"].as_str(),
            Some("missing-or-mismatched" | "scope-mismatch" | "shadowed")
        ) {
            crate::session_lock::ConsoleLock::default()
                .wait(self.automated().await?.focus())
                .await;
            let submitted = self
                .automated()
                .await?
                .evaluate(&script(expected, true))
                .await?;
            if submitted["submitted"] != true || !submitted["error"].is_null() {
                bail!("NuGet policy was not saved: {}", submitted["error"]);
            }
            let pending = self
                .wait_for_page(
                    &script(expected, false),
                    |s| !s["error"].is_null() || s["pending"] != true,
                    "Waiting for NuGet policy confirmation.",
                    None,
                )
                .await?;
            if !pending["error"].is_null() {
                bail!("NuGet policy save failed: {}", pending["error"]);
            }
            snapshot = self.inspect_nuget(expected, true).await?;
            policy_changed = true;
            state = crate::nuget_policy::state(
                snapshot["policies"]
                    .as_array()
                    .context("fresh policy readback unavailable")?,
                expected,
                snapshot["username"].as_str().unwrap_or_default(),
            )?;
        }
        println!("{}", json!({"nuget_policy":state}));
        if state["ready_for_publish"] != true {
            bail!(
                "NuGet policy is {}; confirm the repository binding and renew expired activation in NuGet Trusted Publishing before retrying",
                state["status"]
            );
        }
        if state["verified"] != true {
            self.values.insert(
                format!(
                    "temporary_nuget:{}:{}",
                    expected["workflow"], expected["environment"]
                ),
                expected.to_string(),
            );
        }
        let mut args = vec![
            "variable".into(),
            "ensure".into(),
            "NUGET_USER".into(),
            "--value".into(),
            account.into(),
            "--repo".into(),
            slug.to_owned(),
        ];
        if let Some(environment) = expected["environment"].as_str() {
            args.extend(["--env".into(), environment.into()]);
        }
        let variable = GhManager.call(&args, None, self.options.repository).await?;
        if variable["verified"] != true
            || variable["effective"].as_array().is_none_or(|values| {
                values.is_empty() || values.iter().any(|v| v["value"] != account)
            })
        {
            bail!("effective NUGET_USER readback did not verify the profile");
        }
        if policy_changed || variable["changed"] == true {
            self.values.insert("recovery_changed".into(), "true".into());
        }
        if slug.eq_ignore_ascii_case("linksplatform/memory") && expected["environment"].is_null() {
            if crate::nuget_policy::memory_ready(&snapshot, expected, account)? {
                self.values.insert("memory_ready".into(), "true".into());
            } else {
                self.values.remove("memory_ready");
            }
        }
        self.values.insert(
            format!(
                "verified_nuget:{}",
                expected["workflow"].as_str().unwrap_or_default()
            ),
            "true".into(),
        );
        self.conditions.remove("trust-missing");
        self.values.insert(
            "nuget_evidence".into(),
            json!({"policy":state,"variable":variable}).to_string(),
        );
        println!("NuGet policy and effective NUGET_USER verified; preflight readiness is unknown. Authentication exchange, PackageVerify, actual push and public consumer validation remain separate CI gates. Existing fallback secrets are retained.");
        Ok(())
    }
}
