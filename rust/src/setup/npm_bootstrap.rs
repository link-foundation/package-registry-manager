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
        let mut delays = [1, 2, 4, 8, 16, 30, 30, 30].into_iter();
        let mut can_submit =
            step.id == "stage-publish" && !self.values.contains_key("resume_stage");
        loop {
            let rows: Vec<serde_json::Value> = serde_json::from_str(
                &self
                    .stage_read(&["stage", "list", &item.name, "--json"])
                    .await?,
            )?;
            if rows.is_empty() && can_submit && !self.values.contains_key("stage_placeholder") {
                break;
            }
            let [row] = rows.as_slice() else {
                anyhow::bail!("Pending stage unverified. Inspect npm stage list before resuming.");
            };
            let waiting = validating(
                row,
                &item.name,
                item.version.as_deref().context("Missing stage version")?,
                &actor,
                self.values
                    .get("pack_shasum")
                    .context("Missing pack checksum")?,
            )?;
            if can_submit {
                // Adopt a matching stage created before receipts were supported.
                self.stage_pin()?;
                self.remember_stage()?;
            }
            can_submit = false;
            if waiting {
                let delay = delays.next().context("npm is still validating. Repeat setup with the same inputs to resume verification.")?;
                println!("npm is validating the stage. Checking again in {delay}s.");
                tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
                continue;
            }
            self.values.insert("pending_stage".into(), "true".into());
            println!("Pending review only. Do not approve a failing build. Validate any new trusted publisher within two days by a successful trusted publish or recreate it.");
            return Ok(());
        }
        self.stage_pin()?;
        let file = self.values.get("tarball").context("missing tarball")?;
        ensure!(
            self.values.get("pack_digest")
                == Some(&super::pack_session::digest(std::path::Path::new(file))?),
            "Packed artifact SHA-512 changed before staging"
        );
        self.remember_stage()?;
        ensure!(
            self.run_process(step, true).await?.code == 0,
            "Stage submission uncertain. Resume by checking the authenticated stage list."
        );
        Ok(())
    }
}

fn validating(
    row: &serde_json::Value,
    name: &str,
    version: &str,
    actor: &str,
    sum: &str,
) -> Result<bool> {
    ensure!(
        row["packageName"] == name
            && row["version"] == version
            && row["actor"] == actor
            && row.get("actorType").is_none_or(|kind| kind == "user")
            && row["shasum"] == sum,
        "Conflicting npm stage. Inspect the authenticated stage list."
    );
    match row["status"].as_str() {
        Some("validating") => Ok(true),
        Some("staged" | "pending" | "pending-review" | "pending_review") => Ok(false),
        Some("rejected" | "failed" | "validation-failed" | "validation_failed") => anyhow::bail!("npm rejected stage validation. Inspect the authenticated stage list before continuing."),
        _ => anyhow::bail!("Conflicting npm stage status. Inspect the authenticated stage list."),
    }
}

#[cfg(test)]
mod tests {
    use super::validating;
    use serde_json::json;

    #[test]
    fn stage_validation_rechecks_identity_before_status() {
        let mut row = json!({"packageName":"pkg","version":"1","actor":"user","shasum":"sum","status":"validating"});
        let check = |row: &serde_json::Value| validating(row, "pkg", "1", "user", "sum");
        assert!(check(&row).unwrap());
        row["status"] = json!("staged");
        assert!(!check(&row).unwrap());
        row["status"] = json!("rejected");
        assert!(check(&row).unwrap_err().to_string().contains("rejected"));
        for field in ["packageName", "version", "actor", "actorType", "shasum"] {
            let mut changed = row.clone();
            changed[field] = json!("wrong");
            assert!(check(&changed)
                .unwrap_err()
                .to_string()
                .contains("Conflicting"));
        }
    }
}
