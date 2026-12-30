use std::path::Path;
use std::process::{Command, Output};

use crate::mock_registry::MockRegistry;

fn polyglot() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/polyglot")
        .to_str()
        .expect("UTF-8 fixture path")
        .to_owned()
}

#[test]
fn token_maintenance_flags_reject_invalid_or_offline_private_inventory() {
    for args in [
        vec![
            "setup",
            "--registry",
            "npm",
            "--rotate-token",
            "CARGO_TOKEN",
        ],
        vec![
            "setup",
            "--registry",
            "crates-io",
            "--rotate-token",
            "{ORG}_TOKEN",
        ],
        vec![
            "inspect",
            "--org",
            "acme",
            "--offline",
            "--token-expiry-days",
            "7",
        ],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_package-registry-manager"))
            .args(args)
            .output()
            .unwrap();
        assert!(!output.status.success());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(
            error.contains("--rotate-token") || error.contains("--token-expiry-days"),
            "{error}"
        );
    }
}

fn run(args: &[&str], registry: Option<&MockRegistry>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_package-registry-manager"));
    command.args(args);
    if let Some(registry) = registry {
        command.envs(registry.env());
    }
    let output = command.output().expect("run package-registry-manager");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

#[test]
fn inspect_emits_machine_readable_output() {
    let repository = polyglot();
    let output = run(
        &[
            "--repository",
            &repository,
            "--format",
            "json",
            "inspect",
            "--offline",
        ],
        None,
    );
    let inspection: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse JSON output");
    assert_eq!(inspection["schema_version"], 1);
    let packages = inspection["packages"].as_array().expect("packages");
    assert_eq!(packages.len(), 9);
    assert!(packages
        .iter()
        .all(|package| package.get("exists_on_registry").is_none()));
    assert_eq!(inspection["repository"]["github_owner"], "acme");
    assert_eq!(inspection["repository"]["github_repository"], "polyglot");
}

#[test]
fn setup_is_safe_by_default() {
    let registry = MockRegistry::start(|_| None);
    let repository = polyglot();
    let output = run(
        &["--repository", &repository, "setup", "--registry", "npm"],
        Some(&registry),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    for expected in [
        "Dry run only",
        "(bootstrap)",
        "npm login --auth-type=web --browser=false",
        "npm publish {tarball} --access public",
        "prerequisites:\n    - Node.js: ",
        "npm two-factor authentication: ",
        "npm logout",
    ] {
        assert!(stdout.contains(expected), "{expected} in\n{stdout}");
    }
    assert!(
        regex::Regex::new(r"npx -y npm@(?:\^12|\^11\.10) trust github @acme/widgets")
            .expect("valid pattern")
            .is_match(&stdout),
        "npm trust through npm 11.10 or 12 in\n{stdout}"
    );
    assert!(registry
        .requests()
        .contains(&"/npm/@acme%2Fwidgets/latest".to_owned()));
}

#[test]
fn plan_all_accepts_the_explicit_all_flag() {
    let repository = polyglot();
    // Docker availability can change between the two CLI processes, even
    // offline. Hold the container path fixed while comparing package selection.
    let args = [
        "--repository",
        &repository,
        "--offline",
        "--container-path",
        "web",
        "plan",
    ];
    let default = run(&args, None);
    let mut explicit = args.to_vec();
    explicit.push("--all");
    assert_eq!(run(&explicit, None).stdout, default.stdout);
}

#[test]
fn setup_all_selects_every_publishable_package_and_accepts_a_registry_filter() {
    let repository = polyglot();
    let output = run(
        &["--repository", &repository, "--offline", "setup", "--all"],
        None,
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    for expected in [
        "npm: @acme/widgets",
        "crates-io: acme-widgets",
        "pypi: acme-widgets",
        "Dry run only",
    ] {
        assert!(stdout.contains(expected), "{expected} in {stdout}");
    }
    let output = run(
        &[
            "--repository",
            &repository,
            "--offline",
            "setup",
            "--all",
            "--registry",
            "npm",
        ],
        None,
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("npm: @acme/widgets"));
    assert!(!stdout.contains("crates-io:"));
    let output = Command::new(env!("CARGO_BIN_EXE_package-registry-manager"))
        .args(["--offline", "setup", "--all", "--package", "tool"])
        .output()
        .unwrap();
    assert!(!output.status.success());
}

#[test]
fn plan_reports_registry_state_in_json() {
    let registry = MockRegistry::start(|_| None);
    let repository = polyglot();
    let output = run(
        &["--repository", &repository, "--format", "json", "plan"],
        Some(&registry),
    );
    let plans: Vec<serde_json::Value> =
        serde_json::from_slice(&output.stdout).expect("parse JSON output");
    let find = |registry: &str| {
        plans
            .iter()
            .find(|plan| plan["registry"] == registry)
            .expect("plan for registry")
    };
    let npm = find("npm");
    assert_eq!(npm["mode"], "bootstrap");
    assert_eq!(npm["package"]["exists_on_registry"], false);
    assert_eq!(npm["package"]["trusted_publishing"], false);
    let docker_hub = find("docker-hub");
    assert_eq!(docker_hub["mode"], "bootstrap");
    assert!(docker_hub["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .any(|step| step["id"] == "publish-container"
            && matches!(step["container_path"].as_str(), Some("local" | "web"))));
}

#[test]
fn plan_package_keeps_only_the_named_package() {
    let repository = polyglot();
    let output = run(
        &[
            "--repository",
            &repository,
            "--format",
            "json",
            "plan",
            "--offline",
            "--package",
            "acme-widgets",
        ],
        None,
    );
    let plans: Vec<serde_json::Value> =
        serde_json::from_slice(&output.stdout).expect("parse JSON output");
    let mut registries: Vec<&str> = plans
        .iter()
        .map(|plan| plan["registry"].as_str().expect("registry"))
        .collect();
    registries.sort_unstable();
    assert_eq!(registries, ["crates-io", "pypi"]);
    assert!(plans
        .iter()
        .all(|plan| plan["package"]["name"] == "acme-widgets"));
    let missing = Command::new(env!("CARGO_BIN_EXE_package-registry-manager"))
        .args([
            "--repository",
            &repository,
            "plan",
            "--offline",
            "--package",
            "missing",
        ])
        .output()
        .expect("run package-registry-manager");
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("package 'missing' was not found"));
}

#[test]
fn dry_run_conflicts_with_execute() {
    let output = Command::new(env!("CARGO_BIN_EXE_package-registry-manager"))
        .args([
            "--repository",
            &polyglot(),
            "--offline",
            "setup",
            "--registry",
            "npm",
            "--dry-run",
            "--execute",
        ])
        .output()
        .expect("run package-registry-manager");
    assert!(!output.status.success());
}

#[test]
fn prints_the_package_version() {
    let output = run(&["--version"], None);
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        format!("package-registry-manager {}\n", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn help_lists_every_catalogue_import_and_launch_channel() {
    let output = run(&["setup", "--help"], None);
    let help = String::from_utf8_lossy(&output.stdout);
    for id in package_registry_manager::sign_in_import::import_sources()
        .into_iter()
        .chain(package_registry_manager::browser_catalogue::launch_channels())
    {
        assert!(help.contains(id), "{id} in\n{help}");
    }
}

#[test]
fn migrate_selects_every_crate_without_package_argument() {
    let root = tempfile::tempdir().unwrap();
    for name in ["first-crate", "second-crate"] {
        let directory = root.path().join(name);
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(
            directory.join("Cargo.toml"),
            format!("[package]\nname = \"{name}\"\nversion = \"1.0.0\"\n"),
        )
        .unwrap();
    }
    let output = run(
        &[
            "--repository",
            root.path().to_str().unwrap(),
            "--offline",
            "setup",
            "--registry",
            "crates-io",
            "--migrate",
        ],
        None,
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("crates-io: first-crate"), "{stdout}");
    assert!(stdout.contains("crates-io: second-crate"), "{stdout}");
    assert!(stdout.contains("Dry run only"));
}

#[test]
fn setup_json_emits_only_the_dry_run_plans() {
    let registry = MockRegistry::start(|_| None);
    let output = run(
        &[
            "--repository",
            &polyglot(),
            "--format",
            "json",
            "setup",
            "--all",
            "--registry",
            "maven-central",
            "--workflow",
            "publish.yml",
        ],
        Some(&registry),
    );
    let plans: Vec<serde_json::Value> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(plans[0]["mode"], "bootstrap");
    assert_eq!(
        plans[0]["package"]["version_state"],
        "manifest-version-absent"
    );
}

#[test]
fn status_offline_rejects_empty_coverage_with_valid_json() {
    for registry in ["npm", "chrome-web-store"] {
        let result = Command::new(env!("CARGO_BIN_EXE_package-registry-manager"))
            .args([
                "status",
                "--offline",
                "--no-release",
                "--require-published",
                "--format",
                "json",
                "--repository",
                &polyglot(),
                "--registry",
                registry,
            ])
            .output()
            .unwrap();
        let report: serde_json::Value =
            serde_json::from_slice(&result.stdout).expect("one status document");
        assert!(!result.status.success());
        assert_eq!(report["summary"]["ok"], false);
        assert_eq!(report["release"]["state"], "skipped");
        if registry == "npm" {
            assert_eq!(report["packages"][0]["state"], "unknown");
        } else {
            assert_eq!(report["summary"]["total"], 0);
        }
    }
}

#[test]
fn status_checks_an_explicit_container_tag_without_release_reads() {
    let registry = MockRegistry::start(|path| match path {
        "/docker/namespaces/acme/repositories/widgets" => {
            Some(r#"{"namespace":"acme","name":"widgets"}"#.into())
        }
        "/docker/namespaces/acme/repositories/widgets/tags/test" => {
            Some(r#"{"name":"test"}"#.into())
        }
        _ => None,
    });
    let output = run(
        &[
            "status",
            "--no-release",
            "--registry",
            "docker-hub",
            "--container-tag",
            "test",
            "--repository",
            &polyglot(),
            "--format",
            "json",
            "--require-published",
        ],
        Some(&registry),
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["packages"][0]["expected_version"], "test");
    assert_eq!(report["packages"][0]["state"], "published");
    assert_eq!(registry.requests().len(), 2);
}

#[cfg(unix)]
#[test]
fn resumes_only_the_selected_github_actor() {
    let test = Path::new(env!("CARGO_MANIFEST_DIR")).join("../js/test/account-choice.test.mjs");
    if !test.exists() || Command::new("node").arg("--version").output().is_err() {
        return;
    }
    let result = Command::new("node")
        .args(["--test", "--test-name-pattern", "CLI pauses"])
        .arg(test)
        .env(
            "PRM_TEST_BINARY",
            env!("CARGO_BIN_EXE_package-registry-manager"),
        )
        .output()
        .expect("run the shared CLI fixture");
    assert!(
        result.status.success(),
        "{}{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn publisher_only_omits_build_and_release() {
    let root = tempfile::tempdir().unwrap();
    let workflows = root.path().join(".github/workflows");
    std::fs::create_dir_all(&workflows).unwrap();
    std::fs::write(root.path().join("Library.csproj"),r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><PackageId>Library</PackageId><Version>1.0.0</Version><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>"#).unwrap();
    std::fs::write(workflows.join("release.yml"),"on: push\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n      - run: dotnet nuget push dist/Library.1.0.0.nupkg\n").unwrap();
    for args in [
        &["init", "-q"][..],
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/example/library.git",
        ],
    ] {
        assert!(Command::new("git")
            .args(args)
            .current_dir(root.path())
            .status()
            .unwrap()
            .success());
    }
    let result = run(
        &[
            "setup",
            "--repository",
            root.path().to_str().unwrap(),
            "--registry",
            "nuget",
            "--offline",
            "--dry-run",
            "--publisher-only",
            "--format",
            "json",
        ],
        None,
    );
    let plans: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
    let steps = plans[0]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 1);
    assert_eq!(steps[0]["id"], "configure-nuget-policy");
}

#[test]
fn conan_external_recipe_and_audit_are_visible_offline() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/memory-conan");
    for command in ["inspect", "plan", "setup", "status"] {
        let mut args = vec![
            "--repository",
            root.to_str().unwrap(),
            "--offline",
            "--format",
            "json",
            command,
        ];
        if command != "inspect" {
            args.extend(["--registry", "conan"]);
        }
        if command == "setup" {
            args.extend(["--audit-provider", "conancenter"]);
        }
        let output = run(&args, None);
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let integrations = &report["integrations"];
        assert_eq!(integrations[0]["channel"], "release-cache", "{command}");
        assert_eq!(integrations[0]["cache_archive"], true);
        assert_eq!(integrations[0]["remote_upload"], false);
        assert_eq!(
            integrations[1]["workflows"],
            serde_json::json!(["quality.yml"])
        );
    }
}

#[test]
fn npm_review_is_visible_in_text_and_json_before_execution() {
    let root = tempfile::tempdir().unwrap();
    let workflows = root.path().join(".github/workflows");
    std::fs::create_dir_all(&workflows).unwrap();
    std::fs::write(workflows.join("release.yml"), "on: push\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm publish\n").unwrap();
    std::fs::write(root.path().join("package.json"), r#"{"name":"@org/demo","version":"1.0.0","scripts":{"prepare":"exit 1","prepack":"exit 1"}}"#).unwrap();
    for format in ["text", "json"] {
        let output = run(
            &[
                "--repository",
                root.path().to_str().unwrap(),
                "--offline",
                "--format",
                format,
                "plan",
                "--registry",
                "npm",
            ],
            None,
        );
        let report = String::from_utf8(output.stdout).unwrap();
        assert!(report.contains("PRM_REVIEWED_BIN_SMOKE"), "{report}");
        assert!(report.contains("PRM_REVIEWED_NPM_BUILD"), "{report}");
        assert!(report.contains("npm ci --ignore-scripts, then npm run --ignore-scripts prepack, then npm run --ignore-scripts prepare"));
    }
}

#[test]
fn scoped_setup_skips_pending_npm_and_other_registries() {
    let registry = MockRegistry::start(|path| {
        path.starts_with("/npm/")
            .then(|| r#"{"name":"@acme/widgets","version":"0.0.0-stage"}"#.into())
    });
    run(
        &[
            "--repository",
            &polyglot(),
            "setup",
            "--registry",
            "crates-io",
            "--package",
            "acme-widgets",
        ],
        Some(&registry),
    );
    assert_eq!(registry.requests(), ["/crates/crates/acme-widgets"]);
}
