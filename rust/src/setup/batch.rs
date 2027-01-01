//! Single-package and repository-wide execution with shared browser/sign-in state.

use anyhow::{bail, Result};

use super::{ExecuteOptions, Session};
use crate::approvals::oidc_release_note;
use crate::model::{Inspection, PlanMode, SetupPlan};
use crate::profile::protect_legacy_profile;
use crate::workflow_proposal::offer_workflow;

fn proposes_workflow(plan: &SetupPlan) -> bool {
    plan.steps.iter().any(|step| {
        matches!(
            step.id.as_str(),
            "add-publishing-workflow" | "migrate-publishing-workflow"
        )
    })
}

fn validate_plan(plan: &SetupPlan, execute: bool) -> Result<()> {
    if execute
        && std::env::var("PRM_NPM_STAGE").is_ok_and(|v| !v.is_empty())
        && (!crate::npm_bootstrap::staging(&plan.package)
            || !plan.steps.iter().any(|s| s.id == "verify-stage")
            || plan.steps.iter().any(|s| {
                matches!(
                    s.id.as_str(),
                    "recover-release"
                        | "trigger-release"
                        | "rerun-release"
                        | "cleanup-migrated-secrets"
                        | "first-publish"
                )
            }))
    {
        bail!("Staging only. Select the exact unpublished npm package with --registry npm --package and omit migration or recovery.");
    }
    if !plan.package.publishable {
        bail!(
            "{} is not publishable: {}",
            plan.package.name,
            plan.package.problems.join("; ")
        );
    }
    if let Some(reason) = &plan.skipped_reason {
        if execute && !proposes_workflow(plan) {
            bail!("{reason}");
        }
    }
    if execute {
        if plan.package.exists_on_registry == Some(false)
            && plan.package.audit.contains_key("npm_build_hooks")
        {
            if let Some(pack) = plan.steps.iter().find(|s| s.id == "pack") {
                let pin = std::env::var("PRM_REVIEWED_NPM_BUILD").unwrap_or_default();
                if !matches!(pin.len(), 40 | 64) || !pin.bytes().all(|b| b.is_ascii_hexdigit()) {
                    bail!("{}", pack.description);
                }
            }
        }
        if let Some(item) = plan
            .prerequisites
            .iter()
            .find(|item| item.id == "python" && item.ok == Some(false))
        {
            bail!("{}; {}", item.detected, item.required);
        }
    }
    Ok(())
}

/// Runs one package, using the repository-wide executor and its cleanup guarantees.
#[allow(clippy::future_not_send)]
pub async fn execute_plan(plan: &SetupPlan, options: &ExecuteOptions<'_>) -> Result<()> {
    execute_plans_with(std::slice::from_ref(plan), options, None, None, None, false).await
}

/// Runs all packages in one browser session, deferring sign-out until the end.
#[allow(clippy::future_not_send)]
pub async fn execute_plans(plans: &[SetupPlan], options: &ExecuteOptions<'_>) -> Result<()> {
    execute_plans_with(plans, options, None, None, None, true).await
}

/// Executes plans with the complete inspection and workflow choice for CI proposals.
#[allow(clippy::future_not_send)]
pub async fn execute_plans_with(
    plans: &[SetupPlan],
    options: &ExecuteOptions<'_>,
    inspection: Option<&Inspection>,
    workflow: Option<&str>,
    environment: Option<&str>,
    summary: bool,
) -> Result<()> {
    execute_plans_with_output(
        plans,
        options,
        inspection,
        workflow,
        environment,
        summary,
        false,
    )
    .await
}

/// Validate and execute setup, optionally leaving dry-run stdout to the JSON renderer.
#[allow(clippy::future_not_send)]
pub async fn execute_plans_with_output(
    plans: &[SetupPlan],
    options: &ExecuteOptions<'_>,
    inspection: Option<&Inspection>,
    workflow: Option<&str>,
    environment: Option<&str>,
    summary: bool,
    quiet_dry_run: bool,
) -> Result<()> {
    crate::identity_conflicts::validate(plans)?;
    if plans.is_empty() {
        bail!("no publishable package manifests were found");
    }
    let mut ready = Vec::new();
    let mut blocked = None;
    for plan in plans {
        if let Err(error) = validate_plan(plan, options.execute) {
            if !options.repository_batch {
                return Err(error);
            }
            eprintln!(
                "{}/{}: {}: {}: blocked: {error:#}",
                plan.repository.github_owner.as_deref().unwrap_or_default(),
                plan.repository
                    .github_repository
                    .as_deref()
                    .unwrap_or_default(),
                plan.registry,
                plan.package.name
            );
            if blocked.is_none() {
                blocked = Some(error);
            }
        } else {
            ready.push(plan.clone());
        }
    }
    if let Some(error) = blocked {
        if !ready.is_empty() {
            Box::pin(execute_plans_with_output(
                &ready,
                options,
                inspection,
                workflow,
                environment,
                summary,
                quiet_dry_run,
            ))
            .await?;
        }
        return Err(error);
    }
    if quiet_dry_run && !options.execute {
        return Ok(());
    }
    for plan in plans {
        if plan.mode == Some(PlanMode::Complete) {
            let remaining = if plan.steps.is_empty() {
                "nothing to do."
            } else {
                "only the repository checks remain."
            };
            let status = if plan.package.trusted_publishing == Some(true) {
                "already publishes through trusted publishing"
            } else {
                "already has the requested trusted publisher"
            };
            println!("{} {status}; {remaining}", plan.package.name);
        }
    }
    if plans
        .iter()
        .all(|plan| plan.mode == Some(PlanMode::Complete) && plan.steps.is_empty())
    {
        if summary {
            println!("\nSetup summary:");
            for plan in plans {
                println!("- {}: {}: complete", plan.registry, plan.package.name);
            }
        }
        return Ok(());
    }
    if !options.execute {
        println!("Dry run only. Re-run with --execute to run these steps and open the registry.");
        return Ok(());
    }
    let missing: Vec<_> = plans
        .iter()
        .filter(|plan| proposes_workflow(plan))
        .collect();
    if !missing.is_empty() {
        if options.repository_batch {
            let roots: std::collections::BTreeSet<_> =
                missing.iter().map(|plan| &plan.repository.root).collect();
            for root in roots {
                let group: Vec<_> = missing
                    .iter()
                    .copied()
                    .filter(|plan| &plan.repository.root == root)
                    .collect();
                let inspection = Inspection {
                    schema_version: 1,
                    repository: group[0].repository.clone(),
                    packages: group.iter().map(|plan| plan.package.clone()).collect(),
                    skipped: Vec::new(),
                };
                let url = offer_workflow(
                    &inspection,
                    &group,
                    std::path::Path::new(root),
                    options.yes,
                    options.verbose,
                    crate::workflow_proposal::WorkflowOptions {
                        workflow,
                        environment,
                    },
                )
                .await?;
                if summary {
                    for plan in group {
                        println!(
                            "- {}/{}: {}: {}: {}",
                            plan.repository.github_owner.as_deref().unwrap_or_default(),
                            plan.repository
                                .github_repository
                                .as_deref()
                                .unwrap_or_default(),
                            plan.registry,
                            plan.package.name,
                            if url.is_some() {
                                "workflow-pr"
                            } else {
                                "blocked"
                            }
                        );
                    }
                }
            }
            let ready: Vec<_> = plans
                .iter()
                .filter(|plan| !missing.contains(plan))
                .cloned()
                .collect();
            if !ready.is_empty() {
                Box::pin(execute_plans_with_output(
                    &ready,
                    options,
                    None,
                    workflow,
                    environment,
                    summary,
                    quiet_dry_run,
                ))
                .await?;
            }
            return Ok(());
        }
        let fallback = Inspection {
            schema_version: 1,
            repository: plans[0].repository.clone(),
            packages: plans.iter().map(|plan| plan.package.clone()).collect(),
            skipped: Vec::new(),
        };
        let url = offer_workflow(
            inspection.unwrap_or(&fallback),
            &missing,
            options.repository,
            options.yes,
            options.verbose,
            crate::workflow_proposal::WorkflowOptions {
                workflow,
                environment,
            },
        )
        .await?;
        if summary {
            println!("\nSetup summary:");
            for plan in plans {
                let status = if missing.contains(&plan) && url.is_some() {
                    "workflow-pr"
                } else {
                    "blocked"
                };
                println!("- {}: {}: {status}", plan.registry, plan.package.name);
            }
        }
        return Ok(());
    }
    protect_legacy_profile(options.repository, options.browser_profile, options.verbose).await?;
    let mut browser = None;
    let mut browser_headless = false;
    let mut crates_verified = false;
    let mut secrets = std::collections::BTreeMap::new();
    let mut central_namespaces = std::collections::BTreeMap::new();
    let mut central_pairs = std::collections::BTreeMap::new();
    let mut sessions = Vec::new();
    let mut outcomes = Vec::new();
    let mut failure = None;
    let mut rotations: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();
    let plan_options: Vec<_> = plans
        .iter()
        .map(|plan| ExecuteOptions {
            repository: std::path::Path::new(&plan.repository.root),
            ..options.clone()
        })
        .collect();
    let domains: Vec<_> = plans
        .iter()
        .flat_map(|plan| {
            crate::sign_in_import::sign_in_domains(plan.registry)
                .iter()
                .copied()
        })
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let rotation_keys = plans
        .iter()
        .zip(&plan_options)
        .map(|(plan, options)| -> Result<Option<String>> {
            Ok(
                if plan
                    .steps
                    .iter()
                    .any(|step| step.id == "rotate-crates-token")
                {
                    let config_path = options.repository.join(".package-registry-manager.json");
                    let config: serde_json::Value = match std::fs::read_to_string(config_path) {
                        Ok(contents) => serde_json::from_str(&contents)?,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            serde_json::Value::Null
                        }
                        Err(error) => return Err(error.into()),
                    };
                    let owner = plan.repository.github_owner.as_deref().unwrap_or_default();
                    let scope = if config["tokens"]["crates-io"]["level"] == "repo" {
                        format!(
                            "{owner}/{}",
                            plan.repository
                                .github_repository
                                .as_deref()
                                .unwrap_or_default()
                        )
                    } else {
                        owner.into()
                    };
                    Some(format!(
                        "{scope}:{}",
                        options.secret_name.unwrap_or("CARGO_TOKEN")
                    ))
                } else {
                    None
                },
            )
        })
        .collect::<Result<Vec<_>>>()?;
    for ((plan, options), rotation_key) in plans.iter().zip(&plan_options).zip(rotation_keys) {
        if let Some(status) = rotation_key.as_ref().and_then(|key| rotations.get(key)) {
            outcomes.push(status.clone());
            continue;
        }
        let mut session = Session::new(plan, options);
        session.secret_list = secrets.remove(options.repository);
        session.central_pairs = central_pairs;
        session.central_namespaces = central_namespaces;
        if plan.registry == crate::Registry::MavenCentral {
            session.central_packages = serde_json::json!(plans
                .iter()
                .filter(|p| p.registry == plan.registry
                    && p.repository.root == plan.repository.root
                    && p.skipped_reason.is_none())
                .map(|p| &p.package)
                .collect::<Vec<_>>());
        }
        session.toggle("crates-verified", crates_verified && browser.is_some());
        session.browser = browser.take();
        session.browser_headless = browser_headless;
        session.domains.clone_from(&domains);
        let result = session.run().await;
        let deferred = session
            .cleanup(plans.len() > 1 || !session.recovery_steps.is_empty(), false)
            .await;
        if let Some(list) = session.secret_list.take() {
            secrets.insert(options.repository.to_owned(), list);
        }
        central_namespaces = std::mem::take(&mut session.central_namespaces);
        central_pairs = std::mem::take(&mut session.central_pairs);
        crates_verified = session.holds("crates-verified");
        browser = session.browser.take();
        browser_headless = session.browser_headless;
        let details = session
            .values
            .get("secret_scope")
            .map_or(String::new(), |scope| {
                format!(
                    "; {scope} secret{}",
                    session
                        .values
                        .get("fallback_reason")
                        .map_or(String::new(), |reason| format!("; {reason}"))
                )
            });
        if let Err(error) = result {
            outcomes.push(format!("failed{details}"));
            record_failure(&mut failure, error);
        } else {
            let incomplete = (!session.incomplete.is_empty()).then(|| {
                let steps: Vec<_> = session
                    .incomplete
                    .iter()
                    .map(|entry| {
                        format!(
                            "{} {}",
                            entry["step"].as_str().unwrap_or_default(),
                            entry["status"].as_str().unwrap_or_default()
                        )
                    })
                    .collect();
                format!("incomplete ({})", steps.join(", "))
            });
            let status = if let Some(status) = session.values.get("migration_status") {
                status.as_str()
            } else if let Some(incomplete) = &incomplete {
                incomplete.as_str()
            } else if session.values.contains_key("manifest_pr") {
                if session.values["manifest_pr"].is_empty() {
                    "blocked"
                } else {
                    "manifest-pr"
                }
            } else if session.values.contains_key("pending_stage") {
                "pending-review"
            } else if plan.steps.is_empty() {
                "complete"
            } else if session.values.contains_key("distribution_unverified") {
                "unverified"
            } else {
                "configured"
            };
            outcomes.push(format!("{status}{details}"));
            if let Some(prefill) = &plan.oidc_publisher {
                if plan.registry == crate::Registry::Npm && !session.holds("oidc-release-verified")
                {
                    let settings = if session.values.contains_key("publisher_stored") {
                        "verified"
                    } else {
                        "unverified"
                    };
                    println!("npm publisher settings {settings}. A release through {} remains unverified.",prefill.workflow);
                } else if plan.package.authentication_gate.is_some() {
                    println!(
                        "{}",
                        crate::activation::guidance(
                            &plan.package,
                            Some(&prefill.workflow),
                            prefill.environment.as_deref()
                        )
                    );
                } else {
                    println!("\n{}", oidc_release_note(&prefill.workflow));
                }
            }
        }
        sessions.push((session, deferred));
        if let Some(key) = rotation_key {
            rotations.insert(key, outcomes.last().expect("rotation outcome").clone());
        }
        if failure.as_ref().is_some_and(|err| {
            !options.repository_batch || err.is::<crate::sign_in_import::SelectionRequired>()
        }) {
            break;
        }
    }
    if failure.is_none() {
        let changes: std::collections::BTreeSet<_> = sessions
            .iter()
            .filter(|(s, _)| s.values.contains_key("recovery_changed"))
            .map(|(s, _)| {
                (
                    s.plan.repository.root.clone(),
                    s.plan.oidc_publisher.as_ref().map(|p| p.workflow.clone()),
                )
            })
            .collect();
        let mut recovered = std::collections::BTreeSet::new();
        for (index, (session, _)) in sessions.iter_mut().enumerate() {
            let steps = std::mem::take(&mut session.recovery_steps);
            if steps.is_empty() {
                continue;
            }
            if changes.contains(&(
                session.plan.repository.root.clone(),
                session
                    .plan
                    .oidc_publisher
                    .as_ref()
                    .map(|p| p.workflow.clone()),
            )) {
                session
                    .values
                    .insert("verified_recovery_change".into(), "true".into());
            }
            session
                .values
                .insert("draining_recovery".into(), "true".into());
            let key = (
                session.plan.repository.root.clone(),
                session.values.get("failed_run_id").cloned(),
            );
            for step in steps {
                if step.id == "rerun-release" && !recovered.insert(key.clone()) {
                    continue;
                }
                if step.when.as_ref().is_some_and(|when| !session.holds(when)) {
                    continue;
                }
                if let Err(error) = session.run_step(&step).await {
                    failure = Some(error);
                    break;
                }
            }
            if failure.is_some() {
                break;
            }
            if session.values.contains_key("nuget_release_verified")
                || session.values.contains_key("bootstrap_release_verified")
            {
                outcomes[index] = "verified".into();
            }
        }
    }
    // One logout per registry/tool, including on failure. Short-lived crates.io
    // tokens and temporary release worktrees are already cleaned per package.
    let preserve_npm_session = sessions
        .iter()
        .any(|(session, _)| session.holds("npm-name-refused"));
    let mut signed_out = std::collections::BTreeSet::new();
    for (mut session, deferred) in sessions {
        session.browser = browser.take();
        session.browser_headless = browser_headless;
        for step in deferred {
            if preserve_npm_session && step.id == "sign-out" {
                println!(
                    "Keeping the npm session after a naming refusal; rename the package and retry."
                );
                continue;
            }
            if signed_out.insert((session.plan.registry, step.id.clone())) {
                if let Err(error) = session.run_step(&step).await {
                    eprintln!("warning: {} failed: {error:#}", step.id);
                }
            }
        }
        session.shim = None;
        browser = session.browser.take();
        browser_headless = session.browser_headless;
    }
    if let Some(browser) = browser {
        browser.close().await;
    }
    if summary {
        println!("\nSetup summary:");
        for (index, plan) in plans.iter().enumerate() {
            println!(
                "- {}{}: {}: {}",
                if options.repository_batch {
                    format!(
                        "{}/{}: ",
                        plan.repository.github_owner.as_deref().unwrap_or_default(),
                        plan.repository
                            .github_repository
                            .as_deref()
                            .unwrap_or_default()
                    )
                } else {
                    String::new()
                },
                plan.registry,
                plan.package.name,
                outcomes.get(index).map_or("not-run", String::as_str)
            );
        }
    }
    if let Some(error) = failure {
        return Err(error);
    }
    Ok(())
}

fn record_failure(failure: &mut Option<anyhow::Error>, error: anyhow::Error) {
    if failure.is_none() || error.is::<crate::sign_in_import::SelectionRequired>() {
        *failure = Some(error);
    }
}

#[cfg(test)]
mod tests {
    use crate::sign_in_import::SelectionRequired;

    #[test]
    fn a_later_selection_checkpoint_stops_a_batch_after_an_earlier_failure() {
        let mut failure = Some(anyhow::anyhow!("first package failed"));
        super::record_failure(&mut failure, SelectionRequired("choose".into()).into());
        assert_eq!(
            failure.unwrap().downcast::<SelectionRequired>().unwrap().0,
            "choose"
        );
    }
}
