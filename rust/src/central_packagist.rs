//! Handlers for the generated Central, Packagist and Gradle-toolchain steps.
//!
//! None of them is ever routed to the crates.io session; each returns a
//! structured result whose status is only `verified`, `present`,
//! `configured` or `not-used` when fresh read-back evidence exists.
use crate::github::GithubGateway;
use crate::model::{Registry, SetupPlan, SetupStep};
use crate::registry_state::RegistryClient;
use anyhow::Result;
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

/// Generated Central, Packagist, `SwiftPM` and Gradle step ids with their own handlers.
pub const CENTRAL_PACKAGIST_STEPS: [&str; 11] = [
    "ensure-central-credential-pair",
    "verify-namespace",
    "ensure-signing-key",
    "verify-central-publication",
    "ensure-packagist-package",
    "verify-packagist-package",
    "packagist-github-hook",
    "packagist-update-api",
    "verify-swift-release",
    "verify-swift-consumer",
    "verify-gradle-toolchain",
];

/// Statuses backed by evidence (or an explicit "not used"); anything else keeps setup incomplete.
pub const COMPLETE_STATUSES: [&str; 4] = ["verified", "present", "configured", "not-used"];

/// Reads the open Central Portal user-token dialog in the page; values stay in memory.
#[must_use]
pub fn read_central_pair_script() -> String {
    let source = include_str!("central-token-page.mjs")
        .split_once("export default ")
        .expect("page function")
        .1;
    format!("({source})()")
}

/// Everything a generated step reads: the plan, a GitHub gateway, and a
/// registry HTTP client whose endpoints tests can override.
pub struct StepContext<'a, G: GithubGateway> {
    /// GitHub reads and gh-manager commands.
    pub github: &'a G,
    /// Public registry reads.
    pub client: &'a RegistryClient,
    /// The plan being executed.
    pub plan: &'a SetupPlan,
    /// Working directory for gateway calls.
    pub cwd: &'a Path,
    /// Bound for following a restarted run.
    pub wait_timeout: Duration,
}

/// One public HTTP answer; `status` is `None` for a transport failure.
#[derive(Debug, Clone, Default)]
pub struct HttpAnswer {
    /// HTTP status, when a response arrived.
    pub status: Option<u16>,
    /// JSON body of a successful GET.
    pub json: Option<Value>,
    /// Transport failure reason.
    pub reason: Option<String>,
}

impl HttpAnswer {
    pub(crate) fn shown(&self) -> String {
        self.status
            .map_or_else(|| "transport".to_owned(), |status| status.to_string())
    }
}

/// GET (JSON) or HEAD one public URL; never sends credentials.
pub async fn http(client: &RegistryClient, url: &str, head: bool) -> HttpAnswer {
    let request = if head {
        client.client.head(url)
    } else {
        client.client.get(url)
    };
    match request.header("accept", "application/json").send().await {
        Ok(response) => {
            let status = response.status();
            if client.verbose() {
                eprintln!(
                    "{} {url} -> {}",
                    if head { "HEAD" } else { "GET" },
                    status.as_u16()
                );
            }
            let json = if !head && status.is_success() {
                response
                    .bytes()
                    .await
                    .ok()
                    .and_then(|body| serde_json::from_slice(&body).ok())
            } else {
                None
            };
            HttpAnswer {
                status: Some(status.as_u16()),
                json,
                reason: None,
            }
        }
        Err(error) => HttpAnswer {
            status: None,
            json: None,
            reason: Some(error.without_url().to_string()),
        },
    }
}

/// Repository setting (secret) names listed in a step's `secrets` detail; never values.
#[must_use]
pub fn step_setting_names(step: &SetupStep) -> Vec<String> {
    step.details
        .get("secrets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["secret"].as_str().map(str::to_owned))
        .collect()
}

/// The plan's GitHub `owner/name`.
#[must_use]
pub fn plan_slug(plan: &SetupPlan) -> Option<String> {
    crate::repository_identity::repository_slug(&plan.repository)
}

/// Which named repository settings exist (repository, then organization scope), from metadata only; values are never read.
#[allow(clippy::future_not_send)]
pub async fn setting_presence(
    github: &impl GithubGateway,
    slug: &str,
    names: &[String],
    cwd: &Path,
) -> Result<(Vec<String>, Vec<String>)> {
    scoped_presence(github, slug, names, cwd, true).await
}

#[allow(clippy::future_not_send)]
async fn scoped_presence(
    github: &impl GithubGateway,
    slug: &str,
    names: &[String],
    cwd: &Path,
    include_org: bool,
) -> Result<(Vec<String>, Vec<String>)> {
    let owner = slug.split('/').next().unwrap_or_default();
    let mut present = Vec::new();
    let mut missing = Vec::new();
    for name in names {
        let mut metadata = github
            .call(
                &[
                    "secret".into(),
                    "get-metadata".into(),
                    name.clone(),
                    "--repo".into(),
                    slug.into(),
                ],
                None,
                cwd,
            )
            .await?;
        if include_org && metadata.is_null() {
            // Organization metadata may be inaccessible (403/404/422): absent.
            metadata = github
                .call(
                    &[
                        "secret".into(),
                        "get-metadata".into(),
                        name.clone(),
                        "--org".into(),
                        owner.into(),
                    ],
                    None,
                    cwd,
                )
                .await
                .unwrap_or(Value::Null);
        }
        if metadata.is_null() {
            missing.push(name.clone());
        } else {
            present.push(name.clone());
        }
    }
    Ok((present, missing))
}

pub(crate) fn maven_path(
    client: &RegistryClient,
    group: &str,
    artifact: &str,
    version: &str,
    extension: &str,
) -> String {
    format!(
        "{}/{}/{artifact}/{version}/{artifact}-{version}.{extension}",
        client
            .endpoints()
            .base(Registry::MavenCentral)
            .unwrap_or_default(),
        group.replace('.', "/")
    )
}

/// Runs a generated step that does not need the session's browser.
///
/// Central and Packagist use the session. `prior` holds earlier step results;
/// `release_verified` records a verified `SwiftPM` release.
#[allow(clippy::future_not_send)]
pub async fn run_generated_step(
    context: &StepContext<'_, impl GithubGateway>,
    step: &SetupStep,
    prior: &[Value],
    release_verified: bool,
) -> Result<Value> {
    match step.id.as_str() {
        "verify-namespace" => Ok(
            json!({"status":"manual-prerequisite","reason":"authenticated Central ownership read-back requires the dedicated browser"}),
        ),
        "ensure-signing-key" => crate::central_signing::ensure(context, step, false).await,
        "verify-central-publication" => {
            Ok(crate::central_publication::verify_recovery(context, step, prior).await)
        }
        "ensure-packagist-package"
        | "verify-packagist-package"
        | "packagist-github-hook"
        | "packagist-update-api" => Ok(
            json!({"status":"session-required","reason":"Packagist steps run through the shared engine and native browser session","stop":true}),
        ),
        "verify-swift-release" => crate::swift_release::verify_swift_release(context, step).await,
        "verify-swift-consumer" => {
            crate::swift_release::verify_swift_consumer(context, step, release_verified).await
        }
        "verify-gradle-toolchain" => Ok(manual_prerequisite(step)),
        other => Ok(json!({
            "status": "unsupported",
            "reason": format!("no handler for {other}"),
            "stop": true,
        })),
    }
}

/// Where the Central pair stands before any browser opens.
#[derive(Debug)]
pub enum CentralPairStart {
    /// Finished without a browser: unsupported, kept, or a prerequisite.
    Done(Value),
    /// Fields are missing and a domain-scoped automated browser may generate them.
    Generate {
        /// The plan's `owner/name`.
        slug: String,
        /// The two selected secret names, username first.
        names: Vec<String>,
        /// Selected names that already exist (replaced together with the pair).
        present: Vec<String>,
        /// Selected names that are missing.
        missing: Vec<String>,
        /// The Central Portal user-token page.
        url: String,
    },
}

/// Decides the Central pair step from secret metadata alone: kept when both
/// fields exist, a structured prerequisite when automation is not allowed,
/// and never a crates.io call or a browser launch.
#[allow(clippy::future_not_send)]
pub async fn central_pair_preflight(
    github: &impl GithubGateway,
    plan: &SetupPlan,
    step: &SetupStep,
    automation_allowed: bool,
    cwd: &Path,
) -> Result<CentralPairStart> {
    let names = step_setting_names(step);
    let Some(slug) = plan_slug(plan).filter(|_| names.len() == 2) else {
        return Ok(CentralPairStart::Done(json!({
            "status": "unsupported",
            "reason": "the Central pair needs GitHub repository coordinates and exactly two selected secret names",
            "stop": true,
        })));
    };
    let (present, missing) = setting_presence(github, &slug, &names, cwd).await?;
    if missing.is_empty()
        && std::env::var("PRM_REPLACE_CENTRAL_PAIR").as_deref() != Ok(slug.as_str())
    {
        let expiry = central_expiry(github, &slug, &names, cwd).await;
        return Ok(CentralPairStart::Done(json!({
            "status": if expiry["expired"]==true{"expired"}else{"present"},
            "stop":expiry["expired"]==true,
            "secrets": present,
            "reason": format!("existing Central secrets kept; presence does not prove token validity. Authorize matched replacement with PRM_REPLACE_CENTRAL_PAIR={slug}"),
            "expiry": expiry,
        })));
    }
    let url = step
        .url
        .clone()
        .unwrap_or_else(|| "https://central.sonatype.com/usertoken".into());
    if !automation_allowed {
        return Ok(CentralPairStart::Done(json!({
            "status": "manual-prerequisite",
            "secrets": missing,
            "reason": format!(
                "generate a Central Portal user token at {url} and store {} as encrypted secrets; automation needs a dedicated profile with domain-scoped sign-in import",
                missing.join(" + ")
            ),
            "stop": true,
        })));
    }
    Ok(CentralPairStart::Generate {
        slug,
        names,
        present,
        missing,
        url,
    })
}

/// Stores a matched Central pair (values on stdin, never in argv or logs),
/// reads both names back, and only then retries the causal failed jobs.
#[allow(clippy::future_not_send)]
pub async fn store_central_pair_with_expiry(
    context: &StepContext<'_, impl GithubGateway>,
    slug: &str,
    names: &[String],
    values: [&str; 2],
    expires_at: Option<&str>,
) -> Result<Value> {
    let input = recovery_input(
        context,
        slug,
        names,
        &json!([context.plan.package]),
        &Value::Null,
    )
    .await;
    store_selected_pair(context, slug, names, values, expires_at, input, false).await
}

#[allow(clippy::future_not_send)]
pub(crate) async fn recovery_input(
    context: &StepContext<'_, impl GithubGateway>,
    slug: &str,
    names: &[String],
    packages: &Value,
    ownership: &Value,
) -> Value {
    let mut input = json!({"operation":"central-recovery","slug":slug,"names":names,"coordinate":context.plan.package.name,"packages":packages,"ownership":ownership});
    input["previous"] = context
        .github
        .central_selection(input.clone())
        .await
        .unwrap_or_default();
    input
}

#[allow(clippy::future_not_send)]
pub(crate) async fn store_selected_pair(
    context: &StepContext<'_, impl GithubGateway>,
    slug: &str,
    names: &[String],
    values: [&str; 2],
    expires_at: Option<&str>,
    input: Value,
    replacement: bool,
) -> Result<Value> {
    if replacement {
        let mut request = input.clone();
        request["previous"] = Value::Null;
        let current = context
            .github
            .central_selection(request)
            .await
            .unwrap_or_default();
        if current["status"] != "eligible" || current != input["previous"] {
            return Ok(
                json!({"status":"unverified","stop":true,"reason":"Central recovery evidence changed while waiting. No secrets were written."}),
            );
        }
    }
    for (name, value) in names.iter().zip(values) {
        let mut args = vec![
            "secret".into(),
            "set".into(),
            name.clone(),
            "--repo".into(),
            slug.into(),
        ];
        if let Some(expiry) = expires_at {
            args.extend(["--expires-at".into(), expiry.into()]);
        }
        if context
            .github
            .call(&args, Some(value), context.cwd)
            .await
            .is_err()
        {
            context.github.call(&args, Some(value), context.cwd).await.map_err(|_|anyhow::anyhow!("Central pair write incomplete at {name}. Replace both fields with PRM_REPLACE_CENTRAL_PAIR={slug} before retrying CI"))?;
        }
    }
    let (_, unread) = scoped_presence(context.github, slug, names, context.cwd, false).await?;
    if !unread.is_empty() {
        return Ok(json!({
            "status": "unverified",
            "secrets": unread,
            "reason": "gh-manager did not read the stored secrets back",
            "stop": true,
        }));
    }
    let retry = retry_selection(context, slug, input).await?;
    Ok(
        json!({"status":"configured","secrets":names,"retry":retry,"replacement":replacement,"expiry":{"status":if expires_at.is_some() {"server-reported"} else {"unknown"},"expires_at":expires_at}}),
    )
}

/// Pressing Enter is never verification.
#[must_use]
pub fn manual_prerequisite(step: &SetupStep) -> Value {
    println!("{}", step.description);
    if let Some(url) = &step.url {
        println!("  {url}");
    }
    json!({"status":"manual-prerequisite","reason":"no automated read-back evidence"})
}

/// Recheck the selected push and missing uploads before targeted repair.
#[allow(clippy::future_not_send)]
pub async fn retry_causal_jobs(
    context: &StepContext<'_, impl GithubGateway>,
    slug: &str,
    names: &[String],
) -> Result<Value> {
    let input = recovery_input(
        context,
        slug,
        names,
        &json!([context.plan.package]),
        &Value::Null,
    )
    .await;
    retry_selection(context, slug, input).await
}

#[allow(clippy::future_not_send)]
async fn retry_selection(
    context: &StepContext<'_, impl GithubGateway>,
    slug: &str,
    input: Value,
) -> Result<Value> {
    if input["previous"]["status"] != "eligible" {
        return Ok(input["previous"].clone());
    }
    let github = context.github;
    let fresh = github.central_selection(input).await.unwrap_or_default();
    let Some(causal) = fresh["jobs"].as_array().filter(|jobs| !jobs.is_empty()) else {
        return Ok(fresh);
    };
    let workflow = &fresh["workflow"];
    let run_id = &fresh["run_id"];
    let request = json!({
        "repo": slug,
        "workflow": workflow,
        "runId": run_id,
        "jobIds": causal,
        "changes": [{"kind":"setting","changed":true,"verified":true}],
        "timeout": u64::try_from(context.wait_timeout.as_millis()).unwrap_or(u64::MAX),
    });
    let directory = tempfile::tempdir()?;
    let file = directory.path().join("repair-evidence.json");
    std::fs::write(&file, serde_json::to_vec(&request)?)?;
    let result = github
        .call(
            &[
                "repair".into(),
                "verify".into(),
                file.to_string_lossy().into_owned(),
                "--timeout".into(),
                context.wait_timeout.as_secs().to_string(),
            ],
            None,
            context.cwd,
        )
        .await?;
    Ok(json!({
        "status": result["status"],
        "run": result["runUrl"],
        "attempt_url":result["runAttempt"].as_u64().map(|attempt| format!("https://github.com/{slug}/actions/runs/{run_id}/attempts/{attempt}")),
        "run_status":result["runStatus"],
        "jobs": causal,
        "head_sha": fresh["head_sha"],
    }))
}

/// Store a pair with unknown expiry; never calculate an artificial lifetime.
#[allow(clippy::future_not_send)]
pub async fn store_central_pair(
    context: &StepContext<'_, impl GithubGateway>,
    slug: &str,
    names: &[String],
    values: [&str; 2],
) -> Result<Value> {
    store_central_pair_with_expiry(context, slug, names, values, None).await
}

/// Existing credential presence is independent of recorded expiry and validity.
#[allow(clippy::future_not_send)]
async fn central_expiry(
    github: &impl GithubGateway,
    slug: &str,
    names: &[String],
    cwd: &Path,
) -> Value {
    let mut values = Vec::new();
    for name in names {
        let expiry = github
            .call(
                &[
                    "variable".into(),
                    "get".into(),
                    format!("{name}_EXPIRES_AT"),
                    "--repo".into(),
                    slug.into(),
                ],
                None,
                cwd,
            )
            .await
            .unwrap_or(Value::Null);
        values.push(expiry["value"].clone());
    }
    let date = values
        .first()
        .and_then(Value::as_str)
        .and_then(|s| crate::timestamps::parse(s).ok());
    if values.len() == 2 && values[0] == values[1] && date.is_some() {
        json!({"status":"recorded","expires_at":values[0],"expired":date.is_some_and(|d| d <= time::OffsetDateTime::now_utc())})
    } else {
        json!({"status":"unknown","reason":"existing encrypted token lifetime is unreadable; no expiry was invented"})
    }
}
