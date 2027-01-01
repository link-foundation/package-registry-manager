//! Repository discovery and package-registry setup planning.

mod account_scan_files;
pub mod activation;
pub mod approvals;
pub mod audit_discovery;
pub mod auth_urls;
pub mod automation;
pub mod bootstrap_reference;
pub mod browser;
pub mod browser_catalogue;
pub mod browser_options;
pub mod central_packagist;
pub mod ci_credential_cycle;
pub mod container_publish;
pub mod containers;
pub mod crates_api;
pub mod crates_tokens;
pub mod credential_browser;
pub mod credential_cycle;
pub mod credential_requirements;
pub mod default_browser;
pub mod discovery;
pub mod extra_flows;
pub mod flows;
mod gecko;
mod git_origin;
pub mod github;
pub mod gradle_distribution;
pub mod identity_conflicts;
pub mod manifest_proposal;
pub mod migration_evidence;
pub mod model;
#[cfg(target_os = "macos")]
mod native_browser;
pub mod npm_package;
pub mod npm_policy;
pub mod npm_similarity;
pub mod nuget_evidence;
pub mod nuget_policy;
mod nuget_preflight;
pub mod organization_scan;
pub mod package_coverage;
pub mod packagist;
pub mod pages;
pub mod plan;
pub mod prerequisites;
pub mod profile;
pub mod publication_state;
pub mod publisher_form;
pub mod publishers;
pub mod publishing_state;
pub mod python;
pub mod registry_state;
pub mod release_recovery;
pub mod release_runs;
pub mod repository_identity;
pub mod repository_repair;
pub mod request_policy;
mod scan_checkpoint;
pub mod scan_sidecars;
mod session_lock;
pub mod setup;
pub mod sign_in_import;
mod sign_in_strategy;
pub mod skips;
pub mod source_code;
pub mod swift_distribution;
pub mod swift_release;
mod timestamps;
pub mod tokens;
pub mod version_guard;
pub mod version_probe;
mod webdriver_automation;
pub mod workflow_migration;
pub mod workflow_proposal;
pub mod workflows;

pub use discovery::{inspect_repository, inspect_repository_with, InspectOptions};
pub use model::{
    Inspection, Package, PlanMode, Registry, RepositoryInfo, SetupPlan, SetupStep, Skipped,
    StepKind,
};
pub use plan::{build_plans, build_plans_for, build_plans_with, PlanOptions};

mod nuget_workflow;

pub mod nuget_migration;

/// Owner-setup prerequisite diagnostics for bounded CI recovery.
pub mod bootstrap_recovery;

mod audit_config;

mod central_publication;

/// Central signing configuration verification.
pub mod central_signing;
pub mod provider_driver;

pub mod npm_bootstrap;
