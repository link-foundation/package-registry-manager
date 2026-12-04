use package_registry_manager::container_publish::{
    container_step, inline_credential, verify_digest, ContainerOptions,
};
use package_registry_manager::{Package, Registry};
use serde_json::json;

#[test]
fn plans_local_hub_and_ephemeral_ghcr_by_default() {
    let mut package = Package::new(
        Registry::DockerHub,
        "acme/app".into(),
        None,
        "images/Dockerfile".into(),
    );
    let options = ContainerOptions {
        docker_available: true,
        ..ContainerOptions::default()
    };
    assert_eq!(
        container_step(&package, &options).unwrap().details["container_path"],
        "local"
    );
    assert_eq!(
        container_step(&package, &ContainerOptions::default())
            .unwrap()
            .details["container_path"],
        "web"
    );
    package.registry = Registry::Ghcr;
    assert_eq!(
        container_step(&package, &options).unwrap().details["container_path"],
        "oidc"
    );
}

#[test]
fn rejects_invalid_inputs_and_unsupported_oidc() {
    let mut package = Package::new(
        Registry::DockerHub,
        "acme/app".into(),
        None,
        "Dockerfile".into(),
    );
    for options in [
        ContainerOptions {
            path: "oidc".into(),
            ..ContainerOptions::default()
        },
        ContainerOptions {
            tag: Some("--evil".into()),
            ..ContainerOptions::default()
        },
        ContainerOptions {
            context: "../outside".into(),
            ..ContainerOptions::default()
        },
    ] {
        assert!(container_step(&package, &options).is_err());
    }
    package.name = "acme/app;echo secret".into();
    assert!(container_step(&package, &ContainerOptions::default()).is_err());
}

#[test]
fn decodes_stored_docker_auth_without_changing_the_config() {
    let config =
        json!({"auths":{"https://index.docker.io/v1/":{"auth":"YWxpY2U6c3RvcmVkLXNlY3JldA=="}}});
    let credential = inline_credential(&config, "https://index.docker.io/v1/").unwrap();
    assert_eq!(credential.username, "alice");
    assert_eq!(credential.secret, "stored-secret");
    assert!(inline_credential(&config, "wrong-host").is_none());
}

#[test]
fn checks_push_against_the_remote_manifest_and_latest_alias() {
    let digest = format!("sha256:{}", "a".repeat(64));
    let other = format!("sha256:{}", "b".repeat(64));
    let pushed = format!("latest: digest: {digest} size: 1234");
    assert_eq!(verify_digest(&pushed, &digest, None).unwrap(), digest);
    assert_eq!(
        verify_digest(&pushed, &digest, Some(&digest)).unwrap(),
        digest
    );
    assert!(verify_digest(&pushed, &other, None).is_err());
    assert!(verify_digest(&pushed, &digest, Some(&other)).is_err());
    assert!(verify_digest("no digest", &digest, None).is_err());
}

#[test]
fn container_plans_honor_workflow_overrides_and_guard_ref_checkout() {
    use package_registry_manager::plan::{build_plans_with, PlanOptions};
    use std::collections::BTreeSet;
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/polyglot");
    let inspection = package_registry_manager::inspect_repository(&root).unwrap();
    let options = PlanOptions {
        workflow: Some("publish.yml".into()),
        container: ContainerOptions {
            path: "local".into(),
            ..ContainerOptions::default()
        },
        ..PlanOptions::default()
    };
    let selected = BTreeSet::from([Registry::DockerHub]);
    let plans = build_plans_with(&inspection, &selected, &options);
    assert_eq!(plans[0].package.workflow.as_deref(), Some("publish.yml"));
    assert_eq!(plans[0].steps[0].id, "publish-container");
    let plans = build_plans_with(
        &inspection,
        &selected,
        &PlanOptions {
            bootstrap_ref: Some("feature".into()),
            ..options
        },
    );
    assert!(plans[0]
        .skipped_reason
        .as_deref()
        .unwrap()
        .contains("Check out --ref"));
}
