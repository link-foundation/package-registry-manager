//! Current-head release recovery. The host owns GitHub authentication.
//! Shared provider checks read explicit destination settings from the environment.
use crate::{
    github::{GhManager, GithubGateway},
    model::{SetupStep, StepKind},
    registry_state::RegistryClient,
    repository_identity::repository_slug,
    setup::ExecuteOptions,
    SetupPlan,
};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{path::Path, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

const ENGINE: &str = concat!(
    include_str!("github-pages.mjs"),
    include_str!("release-trigger.mjs"),
    include_str!("recovery-evidence.mjs"),
    r"
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
const lines=createInterface({input:process.stdin})[Symbol.asyncIterator]();
const read=async()=>JSON.parse((await lines.next()).value);
const ask=async message=>{console.log(JSON.stringify(message));return read();};
try{
 const options=await read();
 const request=async(endpoint,{method,body})=>{
 const reply=await ask({endpoint,method,body});
 if(reply?.prmUnavailable)throw new Error('GitHub release evidence unavailable. Inspect Actions before any further writes.');
 return reply;
 };
 const id=await triggerRelease(options,{pages:githubPages,
 request, parse:source=>ask({source}),
 probe:()=>recoveryEvidence(options,{request,probe:()=>ask({probe:true})}),
 log:job=>ask({job}),sleep
 });
 console.log(JSON.stringify({id}));
}catch(error){console.log(JSON.stringify({error:error.message}));}
"
);

/// Reconcile setup independently from the local manifest's release status.
/// The recovery step will probe the explicitly requested version separately.
pub fn prepare_targets(inspection: &mut crate::model::Inspection, workflow: Option<&str>) {
    for item in &mut inspection.packages {
        item.audit.remove("version_state");
        item.audit.remove("manifest_version_exists");
        if item.registry == crate::Registry::Npm && item.publisher_settings_verified != Some(true) {
            item.trusted_publishing = None;
        }
        if let Some(file) = workflow.filter(|file| item.workflow.as_deref() != Some(*file)) {
            item.workflow = Some(file.to_owned());
            item.workflow_jobs.clear();
        }
    }
}

/// Replace historical retry steps with a single explicit release target.
pub fn plan_recovery(plan: &mut SetupPlan, version: &str, authorize: Option<&str>) -> Result<()> {
    ensure!(
        regex::Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,127}$")?.is_match(version),
        "Invalid release version"
    );
    if let Some(sha) = authorize {
        ensure!(
            regex::Regex::new("^[a-f0-9]{40}$")?.is_match(sha),
            "--allow-release-push requires the full reviewed commit SHA"
        );
    }
    let warning = if plan.registry == crate::Registry::NuGet
        && repository_slug(&plan.repository)
            .is_some_and(|s| s.eq_ignore_ascii_case("linksplatform/memory"))
    {
        "Review before approval. Preflight and push are unknown. With waiting=true, new fragments can enqueue additional releases after recovery. "
    } else {
        ""
    };
    let step = SetupStep::new(
        "recover-release",
        &format!("Verify release of {}@{version}", plan.package.name),
        StepKind::Command,
        format!("{warning}Check the current head, trigger the reviewed workflow and verify the exact public version."),
    )
    .detail("version",json!(version))
    .detail("authorize",json!(authorize));
    plan.steps.retain(|s| {
        !matches!(
            s.id.as_str(),
            "publish-container"
                | "publish-version"
                | "publish-tag"
                | "verify-oidc-release"
                | "rerun-release"
                | "inspect-release-run"
                | "read-release-failure"
                | "trigger-release"
                | "find-release-run"
                | "watch-release"
                | "wait-for-release"
        )
    });
    let pos = plan
        .steps
        .iter()
        .position(|s| {
            (s.id == "wait-for-registry"
                && plan.registry == crate::Registry::PyPi
                && plan.package.exists_on_registry != Some(true))
                || matches!(
                    s.id.as_str(),
                    "verify-central-publication"
                        | "verify-nuget-release"
                        | "verify-packagist-package"
                        | "verify-swift-release"
                        | "confirm-oidc-cleanup"
                )
        })
        .unwrap_or(plan.steps.len());
    for check in &mut plan.steps {
        if check.id == "verify-swift-release" {
            check.details.insert(
                "tag".into(),
                json!(version.strip_prefix('v').unwrap_or(version)),
            );
        }
        if check.id == "verify-central-publication" {
            if let Some(coords) = check.details.get_mut("coordinates") {
                coords["version"] = json!(version);
            }
        }
    }
    if matches!(
        plan.registry,
        crate::Registry::Packagist | crate::Registry::NuGet | crate::Registry::MavenCentral
    ) {
        plan.package.version = Some(version.into());
    }
    plan.steps.insert(pos, step);
    Ok(())
}

async fn github(request: &Value, slug: &str, cwd: &Path) -> Result<Value> {
    if let Some(id) = request["job"].as_u64() {
        return Ok(json!(GhManager.job_log(slug, id, cwd).await?));
    }
    let endpoint = request["endpoint"]
        .as_str()
        .context("missing release endpoint")?
        .trim_start_matches('/');
    ensure!(
        endpoint == format!("repos/{slug}")
            || endpoint.starts_with(&format!("repos/{slug}/"))
            || (request["method"] == "GET"
                && std::env::var("PRM_VCPKG_REGISTRY").is_ok_and(
                    |repo| endpoint.starts_with(&format!("repos/{repo}/contents/versions/"))
                )),
        "unexpected release repository"
    );
    match request["method"].as_str() {
        Some("GET") => GhManager
            .rest(endpoint, cwd)
            .await?
            .context("release metadata unavailable"),
        Some(method @ ("POST" | "PATCH")) => {
            GhManager
                .mutate(method, endpoint, Some(&request["body"]), cwd)
                .await
        }
        _ => bail!("unexpected release operation"),
    }
}

/// Start a validated workflow and retain the exact run ID for further checks.
pub async fn trigger(
    plan: &SetupPlan,
    step: &SetupStep,
    options: &ExecuteOptions<'_>,
    nuget_ready: bool,
) -> Result<u64> {
    let slug = repository_slug(&plan.repository).context("unknown release repository")?;
    let item = &plan.package;
    let workflow = plan
        .oidc_publisher
        .as_ref()
        .map(|p| p.workflow.as_str())
        .or(item.workflow.as_deref())
        .context("select a publishing workflow")?;
    let publisher = item
        .configured_publishers
        .iter()
        .flatten()
        .find(|p| p.repository == slug && p.workflow.as_deref() == Some(workflow));
    let version = step.details.get("version").and_then(Value::as_str);
    let mut response = json!({"nugetReady":nuget_ready,"slug":slug,"workflow":workflow,"registry":plan.registry,"name":item.name,"jobs":item.workflow_jobs,"version":version,"authorize":step.details.get("authorize"),"publisherId":publisher.and_then(|p|p.id.as_deref())});
    let mut child = Command::new("node")
        .args(["--input-type=module", "--eval", ENGINE])
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().context("release stdin")?;
    let mut lines = BufReader::new(child.stdout.take().context("release stdout")?).lines();
    let root = options.repository;
    loop {
        input.write_all(format!("{response}\n").as_bytes()).await?;
        let request: Value =
            serde_json::from_str(&lines.next_line().await?.context("release engine ended")?)?;
        if let Some(error) = request["error"].as_str() {
            bail!("{error}");
        }
        if let Some(id) = request["id"].as_u64() {
            drop(input);
            child.wait().await?;
            println!(
                "  {} https://github.com/{slug}/actions/runs/{id}",
                if version.is_some() && plan.registry != crate::Registry::NuGet {
                    "Verified release in"
                } else {
                    "Following"
                }
            );
            return Ok(id);
        }
        response = if let Some(source) = request["source"].as_str() {
            let local = std::fs::read_to_string(root.join(".github/workflows").join(workflow))?;
            ensure!(
                local.replace("\r\n", "\n") == source.replace("\r\n", "\n"),
                "Release blocked. Refresh the checkout to review the current workflow."
            );
            serde_saphyr::from_str(source)?
        } else if request["probe"] == true {
            let client = RegistryClient::new(options.endpoints.clone(), options.verbose);
            let mut target = item.clone();
            target.version = version.map(str::to_owned);
            let state = Box::pin(crate::version_probe::probe(&client, &target, Some(&slug))).await;
            let mut data = json!(state.audit);
            data["exists"] = json!(state.exists);
            data["trusted"] = json!(state.trusted);
            data
        } else {
            github(&request, &slug, root)
                .await
                .unwrap_or_else(|_| json!({"prmUnavailable":true}))
        };
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use std::io::Write;
    use std::process::{Command, Stdio};

    #[test]
    fn lost_acknowledgement_stops_after_one_dispatch() {
        let mut child = Command::new("node")
            .args(["--input-type=module", "--eval", super::ENGINE])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let head = json!({"sha":"a".repeat(40)});
        let repo = json!({"default_branch":"main"});
        for line in [
            json!({"slug":"org/project","workflow":"release.yml","registry":"npm","jobs":["release"]}),
            repo.clone(),
            head.clone(),
            json!({"content":""}),
            json!({"on":{"workflow_dispatch":{}},"jobs":{"release":{"steps":[{"run":"npm publish"}]}}}),
            json!({"workflow_runs":[]}),
            repo,
            head,
            json!({"prmUnavailable":true}),
        ] {
            writeln!(input, "{line}").unwrap();
        }
        drop(input);
        let result = child.wait_with_output().unwrap();
        let log = String::from_utf8(result.stdout).unwrap();
        assert_eq!(log.matches("dispatches").count(), 1, "{log}");
        assert!(log.contains("Do not redispatch"), "{log}");
    }
}
