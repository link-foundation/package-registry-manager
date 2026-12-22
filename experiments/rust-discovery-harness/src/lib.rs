// Resolve nested modules relative to the same directory as the main crate.
#[path = "../../../rust/src"]
mod modules {
    pub mod audit_config;
    pub mod audit_discovery;
    pub mod containers;
    pub mod credential_cycle;
    pub mod credential_requirements;
    pub mod discovery;
    pub mod gradle_distribution;
    pub mod identity_conflicts;
    pub mod model;
    pub mod package_coverage;
    pub mod pages;
    pub mod publishers;
    #[cfg_attr(not(test), expect(dead_code, reason = "policy is tested directly"))]
    pub mod publishing_state;
    #[expect(
        dead_code,
        reason = "publisher settings are verified outside discovery"
    )]
    pub mod repository_identity;
    pub mod skips;
    pub mod source_code;
    pub mod swift_distribution;
    pub mod timestamps;
    pub mod tokens;
    pub mod workflows;
}
pub use modules::*;

pub use discovery::{inspect_repository, inspect_repository_with, InspectOptions};
pub use model::{
    Inspection, Package, PlanMode, Registry, RepositoryInfo, SetupPlan, SetupStep, Skipped,
    StepKind,
};
