//! Session side of the generated Central, Packagist, `SwiftPM` and Gradle
//! steps: dispatch, the Central user-token browser flow, and recording.
//! None of these steps ever reaches the crates.io session.
use super::{is_yes, prompt, Result, Session, SetupStep, Value};
use crate::browser_options::ImportScope;
use crate::central_packagist::{
    central_pair_preflight, read_central_pair_script, run_generated_step, store_selected_pair,
    CentralPairStart, StepContext, CENTRAL_PACKAGIST_STEPS, COMPLETE_STATUSES,
};
use crate::github::{GhManager, GithubGateway};
use serde_json::json;

/// Whether a generated step has its own handler here.
pub(super) fn handles(step: &SetupStep) -> bool {
    CENTRAL_PACKAGIST_STEPS.contains(&step.id.as_str())
}

#[allow(clippy::future_not_send)] // Browser Commander's native CDP adapter is intentionally !Sync.
impl Session<'_> {
    const fn step_context(&self) -> StepContext<'_, GhManager> {
        StepContext {
            github: &GhManager,
            client: &self.client,
            plan: self.plan,
            cwd: self.options.repository,
            wait_timeout: self.options.wait_timeout,
        }
    }

    /// Runs one generated step and records its structured result. Results
    /// without evidence keep setup incomplete; `stop` ends the plan.
    pub(super) async fn run_central_packagist_step(&mut self, step: &SetupStep) -> Result<()> {
        let result = if self.plan.registry == crate::model::Registry::Packagist {
            self.run_packagist(step).await?
        } else if step.id == "ensure-central-credential-pair" {
            self.ensure_central_pair(step).await?
        } else if step.id == "verify-namespace" {
            self.ensure_central_namespace(step).await?
        } else if step.id == "ensure-signing-key" {
            if self
                .step_results
                .iter()
                .any(|s| s["step"] == "ensure-central-credential-pair" && s["replacement"] == true)
            {
                self.record_generated(step,json!({"status":"not-used","reason":"Central pair recovery preserves signing material"}));
                return Ok(());
            }
            let authorized = self.options.yes || is_yes(&prompt("Verify signing material, publish its public key and store the encrypted signing pair? [y/N] ")?);
            crate::central_signing::ensure(&self.step_context(), step, authorized).await?
        } else {
            let release_verified = self.holds("swift-release-verified");
            run_generated_step(
                &self.step_context(),
                step,
                &self.step_results,
                release_verified,
            )
            .await?
        };
        if step.id == "verify-swift-release" && result["status"] == "verified" {
            self.conditions.insert("swift-release-verified");
        }
        self.record_generated(step, result);
        Ok(())
    }

    fn record_generated(&mut self, step: &SetupStep, mut result: Value) {
        let status = result["status"].as_str().unwrap_or("unknown").to_owned();
        let reason = result["reason"].as_str().map(str::to_owned);
        let stops = result["stop"] == true;
        if let Some(object) = result.as_object_mut() {
            object.remove("stop");
            object.insert("step".into(), json!(step.id));
        }
        println!(
            "{}: {status}{}",
            step.id,
            reason.map_or(String::new(), |reason| format!(" ({reason})"))
        );
        if !COMPLETE_STATUSES.contains(&status.as_str()) {
            self.incomplete.push(result.clone());
        }
        self.step_results.push(result);
        if stops {
            self.stopped = true;
        }
    }

    /// Missing Central secrets are generated once in a domain-scoped
    /// automated browser after explicit confirmation, stored as a matched
    /// pair, read back, and then only the causal failed jobs are retried.
    async fn ensure_central_pair(&mut self, step: &SetupStep) -> Result<Value> {
        let browser = self.options.browser_options;
        let automation_allowed = !self.options.no_browser
            && browser.attach.is_none()
            && browser.import_scope != ImportScope::Full;
        let start = central_pair_preflight(
            &GhManager,
            self.plan,
            step,
            automation_allowed,
            self.options.repository,
        )
        .await?;
        let (slug, names, present, missing, url) = match start {
            CentralPairStart::Done(result) => return Ok(result),
            CentralPairStart::Generate {
                slug,
                names,
                present,
                missing,
                url,
            } => (slug, names, present, missing, url),
        };
        if let Some(retry) = self
            .central_pairs
            .get(&(slug.clone(), names.clone()))
            .filter(|_| missing.is_empty())
        {
            return Ok(
                json!({"status":"present","secrets":names,"retry":retry,"replacement":true,"reason":"Central pair already stored in this batch"}),
            );
        }
        if !present.is_empty()
            && std::env::var("PRM_REPLACE_CENTRAL_PAIR").as_deref() == Ok(slug.as_str())
            && !self.step_results.iter().any(|s| {
                s["step"] == "verify-namespace"
                    && s["status"] == "verified"
                    && s["account"].is_string()
            })
        {
            return Ok(
                json!({"status":"unverified","reason":"Verify the signed-in Central account and namespace before replacing the pair","stop":true}),
            );
        }
        let ownership = self
            .step_results
            .iter()
            .find(|s| s["step"] == "verify-namespace" && s["status"] == "verified")
            .unwrap_or(&Value::Null);
        let input = crate::central_packagist::recovery_input(
            &self.step_context(),
            &slug,
            &names,
            &self.central_packages,
            ownership,
        )
        .await;
        if missing.is_empty() && input["previous"]["status"] != "eligible" {
            return Ok(
                json!({"status":"unverified","stop":true,"reason":"No current failed publication proves this pair needs replacement. Check status --ci-health.","retry":input["previous"]}),
            );
        }
        let replaces = if present.is_empty() {
            String::new()
        } else {
            format!(
                " A Central token is a matched pair, so {} is replaced too.",
                present.join(" + ")
            )
        };
        if !self.options.yes
            && !is_yes(&prompt(&format!(
                "Generate one Central Portal user token and store {} for {slug}?{replaces} [y/N] ",
                names.join(" + ")
            ))?)
        {
            return Ok(json!({
                "status": "interrupted",
                "secrets": missing,
                "reason": "Central user-token creation declined",
                "stop": true,
            }));
        }
        let rotation = std::env::var("PRM_REPLACE_CENTRAL_PAIR").as_deref() == Ok(slug.as_str())
            && ownership["account"].is_string();
        let account = ownership["account"].clone();
        let page = self.visible_automated().await?;
        if !rotation || page.evaluate("location.href").await.unwrap_or_default() != url {
            page.goto(&url).await?;
        }
        let pair = if rotation {
            let id = input["previous"]["run_id"]
                .as_u64()
                .map_or_else(|| "setup".into(), |v| v.to_string());
            let name = format!("prm-{}-{id}", slug.replace('/', "-"));
            let source = include_str!("../central-generate.mjs")
                .split_once("export default ")
                .expect("generation function")
                .1;
            let _ = page
                .evaluate(&format!("({source})({},{account})", json!(name)))
                .await;
            let mut pair = Value::Null;
            for _ in 0..12 {
                pair = page
                    .evaluate(&read_central_pair_script())
                    .await
                    .unwrap_or_default();
                if pair["token_name"] == name
                    && !pair["token_id"].is_null()
                    && pair["expires_at"].is_string()
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            anyhow::ensure!(
                pair["token_name"] == name
                    && !pair["token_id"].is_null()
                    && pair["expires_at"]
                        .as_str()
                        .and_then(|v| crate::timestamps::parse(v).ok())
                        .is_some_and(
                            |v| v <= time::OffsetDateTime::now_utc() + time::Duration::days(190)
                        ),
                "Check the existing Central dialog and token list. Creation was not repeated."
            );
            pair
        } else {
            self.wait_for_page(
                &read_central_pair_script(),
                |p| {
                    ["username", "password"]
                        .iter()
                        .all(|key| p[*key].as_str().is_some_and(|v| !v.is_empty()))
                },
                "Generate the Central token and leave the dialog open. Never paste credentials.",
                None,
            )
            .await?
        };
        let (Some(username), Some(password)) = (
            pair["username"].as_str().filter(|value| !value.is_empty()),
            pair["password"].as_str().filter(|value| !value.is_empty()),
        ) else {
            return Ok(json!({
                "status": "manual-prerequisite",
                "secrets": missing,
                "reason": "the Central token dialog was not readable; nothing was stored, so the pair is still missing",
                "stop": true,
            }));
        };
        if pair["revoked"] == true
            || pair["expires_at"]
                .as_str()
                .and_then(|s| crate::timestamps::parse(s).ok())
                .is_some_and(|expiry| expiry <= time::OffsetDateTime::now_utc())
        {
            return Ok(
                json!({"status":"unverified","reason":"Central returned a revoked or expired token; nothing was stored","stop":true}),
            );
        }
        // The pair is matched: both values are written together after the
        // explicit confirmation above, never one silently.
        let result = store_selected_pair(
            &self.step_context(),
            &slug,
            &names,
            [username, password],
            pair["expires_at"].as_str(),
            input,
            missing.is_empty(),
        )
        .await?;
        if result["status"] == "configured" {
            if !pair["token_id"].is_null() {
                GhManager.call(&["variable".into(), "ensure".into(), "CENTRAL_TOKEN_IDENTITY".into(), "--repo".into(), slug.clone(), "--value".into(), json!({"id":pair["token_id"],"name":pair["token_name"],"expires_at":pair["expires_at"]}).to_string()], None, self.options.repository).await?;
            }

            self.central_pairs
                .insert((slug, names), result["retry"].clone());
            self.conditions.insert("central-pair-stored");
        }
        Ok(result)
    }
}
