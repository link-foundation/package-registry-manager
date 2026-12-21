mod approvals;
mod audit_targets;
mod browser_catalogue;
mod browser_options;
mod browser_profile;
mod crates_api;
mod credential_cycle;
mod issue_39;
mod links_notation_fixture;
mod npm_bootstrap;
mod nuget;
mod pages;
mod pipeline_template;
mod prerequisites;
mod publishers;
mod python;
mod registry_manager;
mod release_runs;
mod repository_transfer;
mod skips;
mod token_flows;
mod tokens;
mod workflow_proposal;

#[path = "ci-cd/mod.rs"]
mod ci_cd;

mod ci_credential_cycle;
mod organization_scan;

mod first_publish;
mod token_rotation;
mod workflow_migration;

mod container_publish;

#[test]
fn release_lock_excludes_obsolete_time_and_cookie_dependencies() {
    let lock: toml::Value = toml::from_str(include_str!("../../Cargo.lock")).unwrap();
    for package in lock["package"].as_array().unwrap() {
        let name = package["name"].as_str().unwrap();
        assert_ne!(name, "chrono");
        if name == "cookie" {
            assert!(!package["version"].as_str().unwrap().starts_with("0.16."));
        }
    }
}
