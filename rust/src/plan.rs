use std::collections::BTreeSet;

use crate::flows::{
    crates_flow, docker_hub_flow, ghcr_flow, npm_flow, pypi_flow, FlowContext, BOOTSTRAP_CONDITIONS,
};
use crate::model::{
    Inspection, Package, PlanMode, Registry, SetupPlan, SetupStep, StepKind,
    TrustedPublisherPrefill,
};
use crate::pages::{pages_steps, PAGES_CHANGES};
use crate::prerequisites::{plan_prerequisites, BrowserDisplay, Environment};
use crate::publishers::TRUSTED_REGISTRIES;
use crate::registry_state::Endpoints;

/// Options that shape setup plans.
#[derive(Debug, Clone, Default)]
#[allow(clippy::struct_excessive_bools)] // Independent CLI choices, rather than exclusive states.
pub struct PlanOptions {
    /// Local container publishing and trusted workflow selection.
    pub container: crate::container_publish::ContainerOptions,
    /// Convert workflow jobs to OIDC with token fallback, then verify publication.
    pub migrate: bool,
    /// Explicitly delete unused token secrets after verified OIDC publication.
    pub delete_token_secrets: bool,
    /// Explicit maintenance of a legacy crates.io secret during OIDC migration.
    pub rotate_token: Option<String>,
    /// Pushed branch or PR head for the first publication.
    pub bootstrap_ref: Option<String>,
    /// Append release-verification steps to flows that support them.
    pub verify_release: bool,
    /// Registry API base URLs used in lookup steps.
    pub endpoints: Endpoints,
    /// The probed local tools (see `probe_environment`); with it npm trust runs
    /// through the npm the Node.js on `PATH` supports, and plans list their
    /// manual prerequisites.
    pub environment: Option<Environment>,
    /// Where browser pages open, for the prerequisites.
    pub browser: BrowserDisplay,
    /// Trusted-publisher workflow file that overrides the detected one.
    pub workflow: Option<String>,
    /// Propose a missing publishing job even when a target workflow is explicit.
    pub add_publish_job: bool,
    /// GitHub environment of the trusted publisher, overriding the detected one.
    pub publisher_environment: Option<String>,
    /// Keep legacy container setup and crates.io's manual first-publish token checklist.
    pub manual: bool,
    /// Installed Python interpreters, when the CLI has probed them.
    pub python: Option<Vec<crate::python::PythonInterpreter>>,
}

/// Build setup plans for every publishable package found during inspection.
#[must_use]
pub fn build_plans(inspection: &Inspection) -> Vec<SetupPlan> {
    build_plans_for(inspection, &BTreeSet::new())
}

/// Build setup plans, optionally restricted to selected registries.
#[must_use]
pub fn build_plans_for(inspection: &Inspection, selected: &BTreeSet<Registry>) -> Vec<SetupPlan> {
    build_plans_with(
        inspection,
        selected,
        &PlanOptions {
            endpoints: Endpoints::from_env(),
            ..PlanOptions::default()
        },
    )
}

/// Build setup plans with explicit options.
#[must_use]
pub fn build_plans_with(
    inspection: &Inspection,
    selected: &BTreeSet<Registry>,
    options: &PlanOptions,
) -> Vec<SetupPlan> {
    inspection
        .packages
        .iter()
        .filter(|package| selected.is_empty() || selected.contains(&package.registry))
        .map(|package| {
            let mut plan = build_plan(inspection, package, options);
            if !selected.is_empty()
                && inspection.repository.pages_workflow.as_ref()
                    != options.workflow.as_ref().or(package.workflow.as_ref())
            {
                plan.steps
                    .retain(|s| s.id != "check-pages" && !PAGES_CHANGES.contains(&s.id.as_str()));
            }
            plan
        })
        .collect()
}

pub(crate) fn base_plan(
    inspection: &Inspection,
    package: &Package,
    steps: Vec<SetupStep>,
) -> SetupPlan {
    SetupPlan {
        credential_policy: crate::credential_cycle::credential_policy(package.registry),
        schema_version: 1,
        registry: package.registry,
        package: package.clone(),
        repository: inspection.repository.clone(),
        steps,
        mode: None,
        prerequisites: Vec::new(),
        oidc_publisher: None,
        skipped_reason: None,
    }
}

fn build_plan(inspection: &Inspection, package: &Package, options: &PlanOptions) -> SetupPlan {
    let owner = package
        .audit
        .get("registry_account")
        .and_then(serde_json::Value::as_str)
        .or(inspection.repository.github_owner.as_deref());
    let name = package
        .name
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let reason = if (package.registry == Registry::Npm
        && package
            .audit
            .get("registry_identity")
            .is_some_and(|v| v != "verified transfer or rename"))
        || package
            .audit
            .get("registry_identity")
            .and_then(serde_json::Value::as_str)
            == Some("possible foreign package collision")
    {
        Some("confirm registry package ownership")
    } else if package
        .repository_mismatches
        .iter()
        .any(|item| item.source == "manifest")
    {
        Some("manifest repository mismatch")
    } else if package.audit.contains_key("template_manifest")
        || matches!(name.as_str(), "my-package" | "my_package")
        || name.ends_with("-ai-driven-development-pipeline-template")
    {
        Some("template placeholder")
    } else if package.registry != Registry::Npm
        && owner.is_some_and(|expected| {
            package
                .audit
                .get("registry_owners")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|owners| {
                    !owners.is_empty()
                        && !owners
                            .iter()
                            .any(|v| v.as_str().is_some_and(|s| s.eq_ignore_ascii_case(expected)))
                })
        })
    {
        Some("package maintained by another account")
    } else {
        None
    };
    if let Some(reason) = reason {
        return SetupPlan {skipped_reason:Some(format!("Blocked: {reason}. Rename the package and update repository in the manifest, then re-run setup.")),..base_plan(inspection,package,Vec::new())};
    }
    if package.publishable
        && matches!(package.registry, Registry::DockerHub | Registry::Ghcr)
        && !options.manual
    {
        return match crate::container_publish::container_step(package, &options.container) {
            Ok(step)
                if options.bootstrap_ref.is_some() && step.details["container_path"] == "local" =>
            {
                SetupPlan {
                    skipped_reason: Some(
                        "Check out --ref before publishing a container locally".into(),
                    ),
                    ..base_plan(inspection, package, Vec::new())
                }
            }
            Ok(step) => SetupPlan {
                credential_policy: crate::credential_cycle::CredentialPolicy {
                    description: if package.registry == Registry::DockerHub {
                        "docker-hub: OIDC connection or DOCKERHUB_TOKEN; Docker credential as fallback".into()
                    } else {
                        crate::credential_cycle::credential_policy(package.registry).description
                    },
                    ..crate::credential_cycle::credential_policy(package.registry)
                },
                package: Package {
                    workflow: options
                        .workflow
                        .clone()
                        .or_else(|| package.workflow.clone()),
                    ..package.clone()
                },
                mode: (package.exists_on_registry == Some(false)).then_some(PlanMode::Bootstrap),
                ..base_plan(inspection, package, vec![step])
            },
            Err(error) => SetupPlan {
                skipped_reason: Some(error.to_string()),
                ..base_plan(inspection, package, Vec::new())
            },
        };
    }
    let Some(version_mode) = version_plan_mode(package).filter(|_| {
        package.publishable
            && !(package.registry == Registry::CratesIo && options.rotate_token.is_some())
    }) else {
        return build_setup_plan(inspection, package, options);
    };

    let mut plan = build_setup_plan(inspection, package, options);
    if plan.skipped_reason.is_some()
        && plan
            .package
            .audit
            .get("publisher_validation")
            .is_some_and(|v| v == "expired")
    {
        return plan;
    }
    let repairing = plan.mode == Some(PlanMode::Repair);
    if !repairing {
        plan.mode = Some(version_mode);
    }
    let step = version_step(package, options, version_mode);
    if version_mode != PlanMode::Release {
        if !repairing && !options.migrate && !options.add_publish_job {
            plan.steps.retain(|step| {
                step.id == "check-pages" || PAGES_CHANGES.contains(&step.id.as_str())
            });
            plan.prerequisites =
                plan_prerequisites(&plan, options.environment.as_ref(), &options.browser);
        }
        plan.steps.push(step);
    } else if let Some(index) = plan.steps.iter().position(|step| {
        matches!(
            step.id.as_str(),
            "publish-tag"
                | "verify-oidc-release"
                | "verify-central-publication"
                | "verify-nuget-release"
                | "verify-packagist-package"
        )
    }) {
        if plan.steps[index].id == "publish-tag" {
            plan.steps[index] = step;
        } else {
            plan.steps.insert(index, step);
        }
    } else {
        plan.steps.push(step);
    }
    plan
}

fn version_step(package: &Package, options: &PlanOptions, mode: PlanMode) -> SetupStep {
    let version = package.version.as_deref().unwrap_or("(unresolved)");
    match mode {
        PlanMode::StaleVersion => {
            let latest = package
                .audit
                .get("latest_version")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("a newer version");
            SetupStep::new(
                "review-manifest-version",
                &format!("Review stale manifest version {version}"),
                StepKind::Manual,
                format!("The registry already reports {latest}. Reconcile the source version with the published releases before planning another release."),
            )
        }
        PlanMode::UnknownVersion => SetupStep::new(
            "recheck-manifest-version",
            "Recheck the exact manifest version",
            StepKind::Manual,
            "Retry the registry lookup and verify the exact version before deciding whether to release it.",
        ),
        _ => {
            let workflow = options.workflow.as_ref().or(package.workflow.as_ref());
            let instruction = match package.registry {
                Registry::GoModules => format!("Publish the Go module using its repository tag for {version}, then request that exact version from the Go proxy."),
                Registry::Packagist => format!("Publish the repository tag for {version}, then verify that Packagist indexes the exact version from the release."),
                _ => workflow.map_or_else(
                    || "Use a reviewed publishing workflow to release the manifest version and verify it in the registry.".to_owned(),
                    |workflow| format!("Release through the existing {workflow} workflow and verify the exact version in the registry."),
                ),
            };
            SetupStep::new(
                "publish-version",
                &format!("Publish version {version}"),
                StepKind::Manual,
                instruction,
            )
        }
    }
}

fn build_setup_plan(
    inspection: &Inspection,
    package: &Package,
    options: &PlanOptions,
) -> SetupPlan {
    if let Some(secret) = options
        .rotate_token
        .as_ref()
        .filter(|_| package.registry == Registry::CratesIo && package.publishable)
    {
        let mut plan = base_plan(inspection, package, vec![SetupStep::new("rotate-crates-token", &format!("Rotate {secret} through crates.io"), StepKind::Api, "Match the existing token, copy endpoint and crate scopes, store the replacement and expiry through gh-manager, verify consumers in CI, then revoke the old token. Migrate the listed repositories to trusted publishing.").confirmed()]);
        plan.credential_policy.mode = "token".into();
        plan.credential_policy.description = "Explicit maintenance of a legacy crates.io secret during migration to trusted publishing".into();
        return plan;
    }
    if !package.publishable {
        return SetupPlan {
            skipped_reason: Some(skipped_reason(package)),
            ..base_plan(inspection, package, Vec::new())
        };
    }
    let check = |id: &str, title: &str, description: &str, program: &str, args: &[&str]| {
        SetupStep::new(id, title, StepKind::Check, description).command(program, args)
    };
    if (options.migrate || options.add_publish_job)
        && package
            .publishing_policy
            .as_deref()
            .is_some_and(|p| p.starts_with("variable-gated-oidc-"))
    {
        if let Some(plan) = crate::activation::reconcile_plan(inspection, package, options) {
            return plan;
        }
        let gate = package
            .authentication_gate
            .as_ref()
            .map(|gate| gate.variable.as_str());
        return base_plan(
            inspection,
            package,
            vec![SetupStep::new(
                "enable-oidc-variable",
                &format!(
                    "Check authentication claims before enabling {}",
                    gate.unwrap_or("OIDC")
                ),
                StepKind::Manual,
                crate::activation::guidance(
                    package,
                    options.workflow.as_deref(),
                    options.publisher_environment.as_deref(),
                ),
            )
            .confirmed()],
        );
    }
    if (options.migrate || options.add_publish_job)
        && matches!(
            package.registry,
            Registry::CratesIo | Registry::Npm | Registry::PyPi | Registry::NuGet
        )
        && package
            .publishing_policy
            .as_ref()
            .map_or(!package.token_secrets.is_empty(), |policy| {
                policy != "oidc-with-token-fallback"
                    && (options.migrate
                        || matches!(policy.as_str(), "token-only" | "mixed-authentication"))
            })
    {
        return base_plan(inspection,package,vec![SetupStep::new("migrate-publishing-workflow", "Convert token publishing in a reviewed pull request", StepKind::Manual, "Convert existing publishing jobs and reusable callers to OIDC, preserve release commands and environment, and retain token secrets as fallback. Review and merge the PR, then re-run setup --migrate to register trust and verify an OIDC release while retaining fallback secrets by default.").confirmed()]);
    }

    let steps = match package.registry {
        Registry::Npm
        | Registry::CratesIo
        | Registry::PyPi
        | Registry::DockerHub
        | Registry::Ghcr | Registry::RubyGems | Registry::NuGet | Registry::Jsr => return flow_plan(inspection, package, options),
        Registry::Cmake | Registry::Conan | Registry::Vcpkg => crate::extra_flows::cpp_flow(package),
        Registry::Swiftpm => {
            let slug = inspection
                .repository
                .github_owner
                .as_ref()
                .zip(inspection.repository.github_repository.as_ref())
                .map(|(owner, repository)| format!("{owner}/{repository}"));
            crate::swift_distribution::swift_plan(package, slug.as_deref())
        }
        Registry::GoModules => vec![
                check(
                    "test-module",
                    "Test the Go module",
                    "Run all module tests before tagging a semantic version.",
                    "go",
                    &["test", "./..."],
                ),
                SetupStep::new(
                    "publish-tag",
                    "Push a semantic-version tag",
                    StepKind::Manual,
                    "Go modules are published from repository tags; after pushing the tag, request it through proxy.golang.org.",
                )
                .url("https://go.dev/ref/mod#publishing-a-module"),
        ],
        Registry::MavenCentral | Registry::VsCodeMarketplace | Registry::OpenVsx | Registry::ChromeWebStore => {
            if package.workflow.is_none() && options.workflow.is_none() { return SetupPlan { skipped_reason: Some(format!("no workflow publishes {} to {}; pass --workflow <file> for an explicit setup target",package.name,package.registry)), ..base_plan(inspection,package,Vec::new()) }; }
            crate::extra_flows::token_flow(package)
        },
        Registry::Packagist => crate::extra_flows::packagist_steps(package),
    };

    let mut plan = base_plan(inspection, package, steps);
    if package.registry == Registry::MavenCentral
        && package.exists_on_registry == Some(false)
        && package
            .audit
            .get("manifest_version_exists")
            .and_then(serde_json::Value::as_bool)
            == Some(false)
    {
        plan.mode = Some(PlanMode::Bootstrap);
    }
    plan
}

pub(crate) fn flow_plan(
    inspection: &Inspection,
    package: &Package,
    options: &PlanOptions,
) -> SetupPlan {
    let repository = &inspection.repository;
    let owner_repo = repository
        .github_owner
        .as_deref()
        .zip(repository.github_repository.as_deref());
    let trusted = TRUSTED_REGISTRIES.contains(&package.registry);
    let workflow = options
        .workflow
        .clone()
        .filter(|_| trusted)
        .or_else(|| package.workflow.clone());
    let environment = if trusted {
        options
            .publisher_environment
            .clone()
            .or_else(|| package.environment.clone())
    } else {
        None
    };
    if trusted && workflow.is_none() && package.workflow_candidates.len() > 1 {
        return SetupPlan {
            skipped_reason: Some(format!(
                "several workflows publish to {} ({}); pass --workflow <file> to choose the trusted publisher",
                package.registry,
                package.workflow_candidates.join(", ")
            )),
            ..base_plan(inspection, package, Vec::new())
        };
    }
    if trusted
        && (workflow.is_none()
            || (options.add_publish_job
                && package.workflow.is_none()
                && package.workflow_candidates.is_empty()))
    {
        return SetupPlan {
            skipped_reason: Some(format!(
                "no workflow publishes {} to {}; CI releases will not reach it; add a publishing job or pass --workflow <file> before attaching a trusted publisher",
                package.name, package.registry
            )),
            ..base_plan(inspection, package, vec![SetupStep::new(
                "add-publishing-workflow",
                "Offer a publishing job in a reviewed pull request",
                StepKind::Manual,
                "Add the missing publishing job to the workflow used by the other registries, on a new branch and pull request. Review and merge it, then re-run setup to attach the trusted publisher.",
            ).confirmed()])
        };
    }
    // Account scans and library callers can choose a target after probing.
    let mut overridden;
    let package =
        if trusted && (options.workflow.is_some() || options.publisher_environment.is_some()) {
            overridden = package.clone();
            if workflow != package.workflow {
                overridden.workflow_jobs.clear();
                overridden.workflow_callees.clear();
            }
            overridden.workflow.clone_from(&workflow);
            overridden.environment.clone_from(&environment);
            if overridden.publisher_settings_verified.is_some()
                || overridden.configured_publishers.is_some()
            {
                crate::repository_identity::verify_publisher_settings(&mut overridden, repository);
            }
            &overridden
        } else {
            package
        };
    if package.registry == Registry::Npm
        && package
            .audit
            .get("publisher_validation")
            .is_some_and(|v| v == "expired")
    {
        return SetupPlan {
            skipped_reason: Some("Blocked: Matching npm publisher expired. Verify current settings before releasing.".into()),
            ..base_plan(inspection, package, Vec::new())
        };
    }
    let context = FlowContext {
        directory: package_directory(&package.manifest),
        slug: owner_repo.map(|(owner, name)| format!("{owner}/{name}")),
        workflow: workflow.clone(),
        environment: environment.clone(),
        verify_release: options.verify_release,
        endpoints: &options.endpoints,
        trust_npm: options
            .environment
            .as_ref()
            .map(|environment| environment.trust_npm.as_str()),
        manual: options.manual,
    };
    let flow = match package.registry {
        Registry::Npm => npm_flow,
        Registry::CratesIo => crates_flow,
        Registry::PyPi => pypi_flow,
        Registry::DockerHub => docker_hub_flow,
        Registry::RubyGems | Registry::NuGet | Registry::Jsr => crate::extra_flows::trusted_flow,
        _ => ghcr_flow,
    };
    let mode = setup_mode(package);
    let mut steps = match mode {
        Some(PlanMode::Complete) => Vec::new(),
        Some(PlanMode::Attach) => flow(package, &context)
            .into_iter()
            .filter(|step| {
                step.when
                    .as_deref()
                    .is_none_or(|when| !BOOTSTRAP_CONDITIONS.contains(&when))
            })
            .collect(),
        Some(PlanMode::Repair) => crate::repository_repair::repair_steps(
            package,
            &context,
            flow(package, &context)
                .into_iter()
                .filter(|step| {
                    step.when.as_deref().is_none_or(|when| {
                        package.exists_on_registry != Some(true)
                            || !BOOTSTRAP_CONDITIONS.contains(&when)
                    })
                })
                .collect(),
        ),
        _ => flow(package, &context),
    };
    if !options.delete_token_secrets {
        steps.retain(|step| {
            !["confirm-oidc-cleanup", "delete-token-secret"].contains(&step.id.as_str())
        });
    }
    if options.migrate && package.registry != Registry::NuGet {
        steps.retain(|step| {
            ![
                "audit-token-secrets",
                "confirm-oidc-cleanup",
                "delete-token-secret",
            ]
            .contains(&step.id.as_str())
        });
        steps.push(SetupStep::new("cleanup-migrated-secrets", "Verify OIDC publication and report fallback secrets", StepKind::Api, "Read current default-branch workflows and successful publishing steps. Retain token secrets and expiry metadata for fallback by default. With --delete-token-secrets, delete repository secrets only after verification and proof of non-use; delete organization secrets only after a fresh complete consumer scan.").confirmed());
    }
    if let Some(reference) = &options.bootstrap_ref {
        if let Some(fetch) = steps
            .iter_mut()
            .find(|step| step.id == "fetch-default-branch")
        {
            fetch.command.as_mut().expect("fetch command").args[2].clone_from(reference);
            fetch.title = format!("Fetch bootstrap ref {reference}");
        }
    }
    if package.audit.contains_key("npm_build_hooks")
        && steps.iter().any(|s| s.id == "prepare-worktree")
    {
        if let Some(sign) = steps.iter().position(|s| s.id == "check-sign-in") {
            let check = steps.remove(sign);
            if let Some(index) = steps.iter().position(|s| s.id == "prepare-worktree") {
                steps.insert(index + 1, check);
            }
        }
    }
    // Scoped plans filter unrelated deployments in build_plans_with.
    if let (Some(slug), Some(pages)) = (&context.slug, &repository.pages_workflow) {
        steps.extend(pages_steps(slug, pages));
    }
    let mut plan = base_plan(inspection, package, steps);
    if package
        .authentication_gate
        .as_ref()
        .is_some_and(|gate| !gate.ineffective)
    {
        plan.credential_policy.description.push(' ');
        plan.credential_policy
            .description
            .push_str(&crate::activation::guidance(
                package,
                workflow.as_deref(),
                environment.as_deref(),
            ));
    }
    plan.mode = mode;
    plan.prerequisites = plan_prerequisites(&plan, options.environment.as_ref(), &options.browser);
    if let (Some((owner, name)), Some(workflow), true) = (owner_repo, workflow, trusted) {
        plan.oidc_publisher = Some(TrustedPublisherPrefill {
            provider: "github-actions".to_owned(),
            organization: owner.to_owned(),
            repository: name.to_owned(),
            workflow,
            environment,
            project: (package.registry == Registry::PyPi).then(|| package.name.clone()),
        });
    }
    if let Some(tools) = &options.python {
        crate::python::apply_python(&mut plan, tools);
    }
    plan
}

/// Choose the setup mode using package-level and exact-version evidence.
#[must_use]
pub fn plan_mode(package: &Package) -> Option<PlanMode> {
    let mode = setup_mode(package);
    if mode == Some(PlanMode::Repair) {
        mode
    } else {
        version_plan_mode(package).or(mode)
    }
}

fn version_plan_mode(package: &Package) -> Option<PlanMode> {
    let state = package
        .audit
        .get("version_state")
        .and_then(serde_json::Value::as_str);
    if state == Some("processing") {
        return Some(PlanMode::UnknownVersion);
    }
    if state == Some("manifest-version-unknown")
        && package
            .audit
            .get("registry_state_reason")
            .and_then(serde_json::Value::as_str)
            != Some("exact-version lookup is unsupported for this provider")
    {
        return Some(PlanMode::UnknownVersion);
    }
    if package.exists_on_registry == Some(true)
        && package
            .audit
            .get("manifest_version_exists")
            .and_then(serde_json::Value::as_bool)
            == Some(false)
    {
        return Some(if state == Some("stale-manifest-version") {
            PlanMode::StaleVersion
        } else {
            PlanMode::Release
        });
    }
    None
}

fn setup_mode(package: &Package) -> Option<PlanMode> {
    if !package.repository_mismatches.is_empty()
        || (package.publisher_settings_verified == Some(false)
            && !package
                .configured_publishers
                .as_ref()
                .is_some_and(Vec::is_empty))
    {
        return Some(PlanMode::Repair);
    }
    match (package.exists_on_registry, package.trusted_publishing) {
        (Some(false), _) => Some(PlanMode::Bootstrap),
        (Some(true), _) if package.publisher_settings_verified == Some(true) => {
            Some(PlanMode::Complete)
        }
        (Some(true), Some(true)) if package.configured_publishers.is_none() => {
            Some(PlanMode::Complete)
        }
        (Some(true), _) => Some(PlanMode::Attach),
        (None, _) => None,
    }
}

/// Explain why a package that must not be published has no setup steps.
#[must_use]
pub fn skipped_reason(package: &Package) -> String {
    if package.problems.is_empty() {
        "the manifest marks this package as not publishable".to_owned()
    } else {
        package.problems.join("; ")
    }
}

pub use crate::model::package_directory;
