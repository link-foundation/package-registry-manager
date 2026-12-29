use super::*;
#[test]
fn unrelated_job_failure_does_not_override_successful_publisher() {
    let mut pkg = Package::new(
        Registry::Npm,
        "demo".into(),
        Some("1".into()),
        "manifest".into(),
    );
    pkg.workflow_jobs.push("publish".into());
    let release = json!({"state":"failed","jobs":[
        {"name":"lint","conclusion":"failure"},
        {"name":"Publish (linux)","conclusion":"success"}
    ]});
    assert_eq!(job_state(&pkg, &release), Some("succeeded"));
    pkg.workflow_jobs = vec!["lint".into()];
    assert_eq!(job_state(&pkg, &release), Some("failed"));
}

#[test]
fn memory_release_attempts_use_failed_steps() {
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/nuget-preflight-attempts.json");
    let cases: Vec<Value> = serde_json::from_slice(&std::fs::read(fixture).unwrap()).unwrap();
    for case in cases {
        let mut pkg = Package::new(
            Registry::NuGet,
            case["package"].as_str().unwrap().into(),
            None,
            "manifest".into(),
        );
        pkg.workflow = Some(case["workflow"].as_str().unwrap().into());
        pkg.audit
            .insert("nuget_user_state".into(), json!("configured"));
        let release = json!({"state":"failed","workflow":case["workflow"],"jobs":[case["job"]]});
        let row = package_status(&pkg, case["version"].as_str(), Some(false), &release);
        let mismatch = case["job"]["id"] == 162_184_830_274_u64;
        assert_eq!(authentication_blocked(&pkg, &release), mismatch);
        assert_eq!(row["nuget_user_state"], "configured");
        assert_eq!(row["nuget_preflight"]["push"], "unknown");
        if !mismatch {
            assert_eq!(row["nuget_preflight"]["exchange"], "success");
            assert_eq!(row["nuget_preflight"]["package_verify"], "failure");
            assert!(row["action"].as_str().unwrap().contains("static-key path"));
        }
    }
}

#[test]
fn unavailable_monitor_preserves_public_registry_result() {
    let pkg = Package::new(
        Registry::NuGet,
        "A.Lib".into(),
        Some("1.0.0".into()),
        "a.csproj".into(),
    );
    let release = json!({"state":"unavailable","run":{"id":42,"attempt":2,"head_sha":"abc"},"job_count":null,"jobs":[]});
    let row = package_status(&pkg, Some("1.0.0"), Some(true), &release);
    assert_eq!(row["state"], "published");
    assert_eq!(row["expected_version_exists"], true);
}

#[test]
fn provider_contract_separates_publication_and_readiness() {
    // This shared test fixture lives outside the distributable crate.
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/status-contract.json");
    let contract: Value = serde_json::from_slice(&std::fs::read(fixture).unwrap()).unwrap();
    for registry in Registry::ALL {
        let pkg = Package::new(
            registry,
            "demo".into(),
            Some("1.0.0".into()),
            "manifest".into(),
        );
        let row = package_status(&pkg, Some("1.0.0"), Some(true), &Value::Null);
        let group = contract
            .as_object()
            .unwrap()
            .iter()
            .find(|(_, list)| list.as_array().unwrap().contains(&row["registry"]))
            .unwrap()
            .0;
        assert_eq!(
            row["capabilities"]["publisher_settings"],
            group == "settings"
        );
        assert_eq!(row["capabilities"]["publication"] == "tag", group == "tag");
        assert_eq!(row["state"], "published");
        assert_ne!(row["readiness"]["state"], "verified");
    }
}
