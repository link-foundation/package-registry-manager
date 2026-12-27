//! Execute transfer repairs without trusting a historical publisher identity.

use anyhow::{anyhow, bail, Result};

use super::{is_yes, prompt, Session};
use crate::crates_api::page_fetch_script;
use crate::manifest_proposal::{offer_manifest_repository, verify_remote_manifest};
use crate::model::{PublisherIdentity, Registry, SetupStep, StepKind};
use crate::repository_identity::{
    npm_publishers, publisher_identities, publisher_matches, repository_slug,
};

pub const PYPI_PUBLISHERS_SCRIPT: &str = r##"(() => [...document.querySelectorAll(".table--publisher-list tbody tr")].flatMap(row => {
  const details = row.querySelector("small");
  const link = details?.querySelector('a[href^="https://github.com/"]');
  const remove = row.querySelector('a[href^="#remove-publisher-"]');
  if (!link || !remove) return [];
  const field = label => {
    const heading = [...details.querySelectorAll("b")].find(item => item.textContent.trim() === label);
    if (!heading) return undefined;
    let value = "";
    for (let node = heading.nextSibling; node && node.nodeName !== "BR"; node = node.nextSibling) {
      if (node.nodeName === "I") return null;
      value += node.textContent;
    }
    return value.trim() || null;
  };
  const workflow = field("Workflow:");
  const environment = field("Environment name:");
  if (!workflow || environment === undefined) return [];
  return [{ id: remove.getAttribute("href").slice(18), repository: link.href, workflow, environment }];
}))()"##;

#[allow(clippy::future_not_send)] // Native browser automation is intentionally !Sync.
impl Session<'_> {
    async fn repository_publishers(&mut self) -> Result<Vec<PublisherIdentity>> {
        match self.plan.registry {
            Registry::Npm => {
                let step = self
                    .plan
                    .steps
                    .iter()
                    .find(|step| step.id == "check-trust")
                    .ok_or_else(|| anyhow!("missing npm trust lookup"))?;
                let result = self.run_process(step, false).await?;
                if result.code != 0 {
                    bail!("could not read npm trusted publishers; repository repair stopped");
                }
                Ok(npm_publishers(&result.stdout))
            }
            Registry::CratesIo => {
                let name = self.plan.package.name.clone();
                let page = self.automated().await?;
                crate::crates_api::settings(&name, async |script: String| {
                    page.evaluate(&script).await
                })
                .await
            }
            _ => {
                let url = format!(
                    "https://pypi.org/manage/project/{}/settings/publishing/",
                    crate::registry_state::encode_uri_component(&self.plan.package.name)
                );
                if self.options.no_browser {
                    bail!("PyPI publisher verification requires an automated browser");
                }
                let script = format!(
                    r##"location.href.split("?")[0].split("#")[0] === {} && document.querySelector(".table--publisher-list, #github-publisher-form") ? {PYPI_PUBLISHERS_SCRIPT} : null"##,
                    serde_json::to_string(&url)?
                );
                if let Some(page) = &self.browser {
                    let rows = page.evaluate(&script).await?;
                    if rows.is_array() {
                        return Ok(publisher_identities(&rows));
                    }
                }
                self.open(&url, true).await?;
                let rows = self
                    .wait_for_page(
                        &script,
                        serde_json::Value::is_array,
                        "Sign in to view the project's PyPI publishers.",
                        Some(""),
                    )
                    .await?;
                Ok(publisher_identities(&rows))
            }
        }
    }

    async fn verify_repository_publisher(&mut self) -> Result<Vec<PublisherIdentity>> {
        let publishers = self.repository_publishers().await?;
        let expected = self
            .plan
            .oidc_publisher
            .as_ref()
            .ok_or_else(|| anyhow!("unknown replacement publisher"))?;
        if !publishers.iter().any(|publisher| {
            publisher_matches(publisher, expected)
                && crate::repository_identity::grants_match(publisher, &self.plan.package)
                    == Some(true)
        }) {
            bail!("registry settings do not list the new repository's workflow and environment; old publishers were kept");
        }
        self.conditions.insert("repository-publisher-verified");
        self.conditions.remove("trust-missing");
        Ok(publishers)
    }

    async fn remove_old_publishers(&mut self) -> Result<()> {
        if !self.holds("repository-publisher-verified") {
            bail!("verify the replacement publisher before removing old trust");
        }
        let publishers = self.verify_repository_publisher().await?;
        let current = repository_slug(&self.plan.repository).unwrap_or_default();
        let pkg = &self.plan.package;
        let former: std::collections::BTreeSet<_> = pkg
            .repository_mismatches
            .iter()
            .filter(|m| {
                matches!(m.source.as_str(), "registry" | "manifest" | "provenance")
                    && !m.repository.eq_ignore_ascii_case(&current)
            })
            .map(|m| m.repository.to_lowercase())
            .collect();
        if former.len() != 1 {
            bail!("cannot identify a unique former repository");
        }
        let expected = self
            .plan
            .oidc_publisher
            .clone()
            .ok_or_else(|| anyhow!("missing publisher"))?;
        let matches = |p: &PublisherIdentity| {
            former.contains(&p.repository.to_lowercase())
                && p.workflow.as_ref() == Some(&expected.workflow)
                && p.environment == expected.environment
        };
        let planned: Vec<_> = pkg
            .configured_publishers
            .as_ref()
            .ok_or_else(|| anyhow!("missing planned settings"))?
            .iter()
            .filter(|p| matches(p))
            .collect();
        let live: Vec<_> = publishers.iter().filter(|p| matches(p)).collect();
        if planned != live
            || live.len() > 1
            || live
                .iter()
                .any(|item| publishers.iter().filter(|p| p.id == item.id).count() != 1)
        {
            bail!("publisher settings changed or ambiguous; refresh the repair plan");
        }
        for publisher in live {
            let id = publisher
                .id
                .as_deref()
                .filter(|id| {
                    !id.is_empty()
                        && id
                            .bytes()
                            .all(|ch| ch.is_ascii_alphanumeric() || b"_-".contains(&ch))
                })
                .ok_or_else(|| anyhow!("the old publisher has no usable registry identifier"))?;
            if !self.options.yes
                && !is_yes(&prompt(&format!(
                    "Remove trusted publisher {} ({})? [y/N] ",
                    publisher.repository,
                    publisher.workflow.as_deref().unwrap_or_default()
                ))?)
            {
                bail!("old publisher removal declined; release retry stopped");
            }
            match self.plan.registry {
                Registry::Npm => {
                    let mut step = self
                        .plan
                        .steps
                        .iter()
                        .find(|step| step.id == "check-trust")
                        .ok_or_else(|| anyhow!("missing npm trust lookup"))?
                        .clone();
                    let command = step
                        .command
                        .as_mut()
                        .ok_or_else(|| anyhow!("missing npm trust command"))?;
                    let index = command
                        .args
                        .iter()
                        .position(|arg| arg == "list")
                        .ok_or_else(|| anyhow!("missing npm list argument"))?;
                    self.require_npm_write().await?;
                    command.args[index] = "revoke".into();
                    command
                        .args
                        .extend(["--id".into(), id.into(), "--yes".into()]);
                    if self.run_process(&step, true).await?.code != 0 {
                        bail!("npm did not revoke the old publisher");
                    }
                }
                Registry::CratesIo => {
                    let response = self
                        .automated()
                        .await?
                        .evaluate(&page_fetch_script(
                            "DELETE",
                            &format!("/api/v1/trusted_publishing/github_configs/{id}"),
                            None,
                        ))
                        .await?;
                    if !response["status"]
                        .as_u64()
                        .is_some_and(|status| (200..300).contains(&status))
                    {
                        bail!("crates.io did not remove the old publisher");
                    }
                }
                _ => {
                    let script = format!(
                        r#"(async () => {{
                        const input = [...document.querySelectorAll('input[name="publisher_id"]')].find(input => input.value === {});
                        const form = input?.closest("form");
                        if (!form || form.method.toLowerCase() !== "post" || form.action !== location.href.split("?")[0]) throw new Error("PyPI publisher removal form unavailable");
                        const response = await fetch(form.action, {{ method: "POST", body: new FormData(form), credentials: "same-origin" }});
                        return {{ status: response.status }};
                    }})()"#,
                        serde_json::to_string(id)?
                    );
                    let result = self.automated().await?.evaluate(&script).await?;
                    if !result["status"]
                        .as_u64()
                        .is_some_and(|status| (200..300).contains(&status))
                    {
                        bail!("PyPI did not remove the old publisher");
                    }
                    let url = format!(
                        "https://pypi.org/manage/project/{}/settings/publishing/",
                        crate::registry_state::encode_uri_component(&self.plan.package.name)
                    );
                    self.automated().await?.goto(&url).await?;
                }
            }
        }
        if self
            .verify_repository_publisher()
            .await?
            .iter()
            .any(matches)
        {
            bail!("the old repository still has a trusted publisher; release retry stopped");
        }
        Ok(())
    }

    pub(super) async fn repository_repair_step(&mut self, step: &SetupStep) -> Result<()> {
        match step.id.as_str() {
            "check-repository-publisher" => {
                let publishers = self.repository_publishers().await?;
                let expected = self
                    .plan
                    .oidc_publisher
                    .as_ref()
                    .ok_or_else(|| anyhow!("unknown replacement publisher"))?;
                if publishers.iter().any(|publisher| {
                    publisher_matches(publisher, expected)
                        && crate::repository_identity::grants_match(publisher, &self.plan.package)
                            == Some(true)
                }) {
                    self.conditions.remove("trust-missing");
                } else {
                    self.conditions.insert("trust-missing");
                }
            }
            "verify-repository-publisher" => {
                self.verify_repository_publisher().await?;
            }
            "remove-old-publisher" => self.remove_old_publishers().await?,
            "fix-manifest-repository" => {
                match offer_manifest_repository(
                    self.plan,
                    self.options.repository,
                    self.options.yes,
                    self.options.verbose,
                )
                .await?
                {
                    Some(url) if url.is_empty() => {}
                    url => {
                        self.values
                            .insert("manifest_pr".into(), url.unwrap_or_default());
                    }
                }
            }
            _ => {
                if !self.holds("repository-publisher-verified") {
                    bail!("verify repository repairs before retrying release jobs");
                }
                let slug = repository_slug(&self.plan.repository).unwrap_or_default();
                let selection = self.select_release_run().await?;
                if !selection.publish_failure {
                    return Ok(());
                }
                let Some(run) = selection.run else {
                    return Ok(());
                };
                println!(
                    "  Selected failed release run: {}",
                    super::json_text(&run["url"])
                );
                let corrected =
                    if let Some(sha) = run["headSha"].as_str().filter(|sha| !sha.is_empty()) {
                        verify_remote_manifest(
                            self.plan,
                            self.options.repository,
                            Some(sha),
                            self.options.verbose,
                        )
                        .await?
                    } else {
                        false
                    };
                if !corrected
                    && !verify_remote_manifest(
                        self.plan,
                        self.options.repository,
                        None,
                        self.options.verbose,
                    )
                    .await?
                {
                    bail!("merge the manifest repository URL fix before retrying release jobs");
                }
                let expected = self
                    .plan
                    .oidc_publisher
                    .as_ref()
                    .ok_or_else(|| anyhow!("unknown replacement publisher"))?;
                let id = super::json_text(&run["databaseId"]);
                let args = if corrected {
                    vec!["run", "rerun", &id, "--repo", &slug, "--failed"]
                } else {
                    vec![
                        "workflow",
                        "run",
                        &expected.workflow,
                        "--repo",
                        &slug,
                        "--ref",
                        &selection.branch,
                    ]
                };
                let retry = SetupStep::new(
                    "retry-repaired-release",
                    &step.title,
                    StepKind::Command,
                    &step.description,
                )
                .command("gh", &args)
                .cwd(".")
                .confirmed();
                self.command(&retry).await?;
                if corrected {
                    self.values.insert("run_id".into(), id);
                    self.conditions.remove("release-dispatch");
                }
            }
        }
        Ok(())
    }
}
