//! Registry and npm pre-publication checks.
use super::Session;
use crate::auth_urls::CommandOutput;
use crate::model::SetupStep;
use crate::npm_package::verify_bins;
use crate::prerequisites::two_factor_mode;
use anyhow::{bail, Context, Result};
use serde_json::Value;
use std::path::Path;

#[allow(clippy::future_not_send)]
impl Session<'_> {
    pub(super) async fn check_registry(&mut self) -> Result<()> {
        let state = self.client.probe_package(&self.plan.package).await;
        if self.plan.steps.iter().any(|s| s.id == "verify-stage") {
            if state.exists == Some(true) {
                bail!("The package is already public. No staging bootstrap allowed.");
            }
            if state
                .audit
                .get("version_state")
                .is_some_and(|v| v == "stage-placeholder")
            {
                self.values
                    .insert("stage_placeholder".into(), "true".into());
                self.conditions.insert("package-missing");
                return Ok(());
            }
        }
        if state
            .audit
            .get("version_state")
            .is_some_and(|s| s == "processing")
        {
            bail!("npm is processing this version. Do not publish again.");
        }
        let Some(exists) = state.exists else {
            bail!(
                "could not determine whether {} exists on {}",
                self.plan.package.name,
                self.plan.registry
            );
        };
        if let Some(owners) = state.audit.get("registry_owners").and_then(Value::as_array) {
            self.values.insert(
                "npm_owners".into(),
                owners
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("\n"),
            );
        }
        self.toggle("package-missing", !exists);
        if state.trusted == Some(true) && self.plan.mode != Some(crate::model::PlanMode::Repair) {
            self.conditions.remove("trust-missing");
        }
        if let Some(version) = state.version {
            self.values.insert("previous_version".to_owned(), version);
        }
        if !exists
            && !self
                .plan
                .steps
                .iter()
                .any(|step| step.when.as_deref() == Some("package-missing"))
        {
            bail!(
                "{} is missing from the registry; re-run plan to get the bootstrap steps",
                self.plan.package.name
            );
        }
        println!(
            "{}",
            if exists {
                "  The package exists; attaching trusted publishing."
            } else {
                "  The package is not published yet; bootstrapping it."
            }
        );
        Ok(())
    }

    pub(super) fn check_two_factor(
        &mut self,
        step: &SetupStep,
        result: &CommandOutput,
    ) -> Result<()> {
        let mode = if result.code == 0 {
            two_factor_mode(&result.stdout).ok()
        } else {
            None
        };
        let Some(mode) = mode else {
            if step.id == "verify-2fa" {
                bail!("could not read the npm profile to verify 2FA");
            }
            eprintln!(
                "warning: could not read the npm profile; npm trust requires two-factor authentication"
            );
            return Ok(());
        };
        if let Some(mode) = mode {
            println!("  Two-factor authentication is on ({mode}).");
            self.values.insert("stage_2fa".into(), "true".into());
            self.conditions.remove("tfa-disabled");
            return Ok(());
        }
        if step.id == "verify-2fa" {
            bail!(
                "two-factor authentication is still off; npm trust requires it, so nothing was published"
            );
        }
        println!(
            "  Two-factor authentication is off; npm trust requires it, so turn it on before anything is published."
        );
        self.conditions.insert("tfa-disabled");
        Ok(())
    }

    pub(super) async fn verify_bins(&self) -> Result<()> {
        let pack = self
            .plan
            .steps
            .iter()
            .find(|step| step.id == "pack")
            .context("the plan has no pack step")?;
        let destination = self
            .values
            .get("pack_destination")
            .context("the tarball was not packed")?;
        verify_bins(
            &self.cwd(pack),
            &Path::new(destination).join("install"),
            &self.plan.package.name,
            self.options.verbose,
        )
        .await
    }
}
