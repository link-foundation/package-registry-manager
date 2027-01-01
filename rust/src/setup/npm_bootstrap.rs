//! Guards for staged and direct npm bootstrap.
use super::{Session, SetupStep};
use crate::model::StepKind;
use anyhow::{ensure, Context, Result};

#[allow(clippy::future_not_send)]
impl Session<'_> {
    pub(super) fn guard_release(&self) -> Result<()> {
        if let Some(reason) = crate::npm_bootstrap::blocker(
            &self.plan.package,
            &self.plan.repository,
            self.plan
                .oidc_publisher
                .as_ref()
                .map(|p| p.workflow.as_str()),
            self.values.get("worktree").map(String::as_str),
        ) {
            anyhow::bail!("{reason}");
        }
        Ok(())
    }
    pub(super) fn stage_pin(&self) -> Result<()> {
        let sha = std::process::Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(
                self.values
                    .get("worktree")
                    .context("missing staging checkout")?,
            )
            .output()?;
        ensure!(
            sha.status.success()
                && crate::npm_bootstrap::staging(&self.plan.package)
                && std::env::var("PRM_NPM_ACTOR").is_ok_and(|s| !s.is_empty())
                && std::env::var("PRM_REVIEWED_NPM_BUILD")
                    .is_ok_and(|v| v == String::from_utf8_lossy(&sha.stdout).trim()),
            "Staging requires the exact package, reviewed SHA and expected npm actor."
        );
        Ok(())
    }
    async fn stage_read(&self, args: &[&str]) -> Result<String> {
        let step =
            SetupStep::new("stage-read", "Read stage", StepKind::Check, "").command("npm", args);
        let result = self.capture(&step).await?;
        ensure!(result.code == 0, "Authenticated npm staging check failed");
        Ok(result.stdout.trim().into())
    }
    pub(super) async fn stage_request(&mut self, step: &SetupStep) -> Result<()> {
        let item = &self.plan.package;
        let actor = std::env::var("PRM_NPM_ACTOR")?;
        ensure!(
            !actor.is_empty()
                && crate::npm_bootstrap::staging(item)
                && self.values.contains_key("stage_2fa")
                && self.stage_read(&["whoami"]).await? == actor
                && self
                    .stage_read(&["--version"])
                    .await?
                    .split('.')
                    .next()
                    .and_then(|v| v.parse::<u32>().ok())
                    .is_some_and(|n| n >= 12),
            "Staging requires npm 12, a matching npm actor and verified 2FA."
        );
        let rows: Vec<serde_json::Value> = serde_json::from_str(
            &self
                .stage_read(&["stage", "list", &item.name, "--json"])
                .await?,
        )?;
        if let [row] = rows.as_slice() {
            ensure!(
                row["packageName"] == item.name
                    && item.version.is_some()
                    && row["version"].as_str() == item.version.as_deref()
                    && row["actor"] == actor
                    && row.get("actorType").is_none_or(|kind| kind == "user")
                    && self
                        .values
                        .get("pack_shasum")
                        .is_some_and(|sum| row["shasum"] == sum.as_str()),
                "Conflicting npm stage. Inspect the authenticated stage list."
            );
            ensure!(row["status"]!="validating", "npm is validating this stage. Resume with the same inputs after validation. No upload repeated.");
            ensure!(
                matches!(
                    row["status"].as_str(),
                    Some("staged" | "pending" | "pending-review" | "pending_review")
                ),
                "Conflicting npm stage. Inspect the authenticated stage list."
            );
            self.values.insert("pending_stage".into(), "true".into());
            println!("Pending review only. Do not approve a failing build. Validate any new trusted publisher within two days by a successful trusted publish or recreate it.");
            return Ok(());
        }
        ensure!(
            rows.is_empty()
                && step.id == "stage-publish"
                && !self.values.contains_key("stage_placeholder"),
            "Pending stage unverified. Inspect npm stage list before resuming."
        );
        self.stage_pin()?;
        let file = self.values.get("tarball").context("missing tarball")?;
        ensure!(
            self.values.get("pack_digest")
                == Some(&super::pack_session::digest(std::path::Path::new(file))?),
            "Packed artifact SHA-512 changed before staging"
        );
        ensure!(
            self.run_process(step, true).await?.code == 0,
            "Stage submission uncertain. Resume by checking the authenticated stage list."
        );
        Ok(())
    }
}
