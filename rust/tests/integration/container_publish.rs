use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

#[test]
fn local_container_cli_uses_stored_helper_credentials_and_checks_the_digest() {
    let node = Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(node.status.success());
    let node = String::from_utf8(node.stdout).unwrap();
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    fs::create_dir(&bin).unwrap();
    let source = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/fake-tools/container-tool.cjs"),
    )
    .unwrap();
    for tool in ["docker", "docker-credential-test"] {
        let file = bin.join(tool);
        fs::write(&file, format!("#!{}\n{source}", node.trim())).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
    }
    fs::write(root.path().join("config.json"), r#"{"credsStore":"test"}"#).unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/polyglot");
    let run = |failure: &str| {
        Command::new(env!("CARGO_BIN_EXE_package-registry-manager"))
            .args([
                "--repository",
                fixture.to_str().unwrap(),
                "--offline",
                "setup",
                "--registry",
                "docker-hub",
                "--execute",
                "--yes",
                "--no-browser",
                "--container-path",
                "local",
                "--container-tag",
                "1.2.3",
                "--container-latest",
            ])
            .env(
                "PATH",
                std::env::join_paths(
                    std::iter::once(bin.clone())
                        .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
                )
                .unwrap(),
            )
            .env("FAKE_STATE", root.path())
            .env("DOCKER_CONFIG", root.path())
            .env("FAKE_DOCKER_FAIL", failure)
            .env_remove("DOCKERHUB_TOKEN")
            .env_remove("DOCKERHUB_USERNAME")
            .output()
            .unwrap()
    };
    let output = run("");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout.contains("verified digest sha256:"));
    assert!(!stdout.contains("stored-container-secret"));
    assert!(stdout.contains("\"--username\" \"[redacted]\""));
    assert!(!stdout.contains("\"--username\" \"publisher\""));
    let log = fs::read_to_string(root.path().join("container.jsonl")).unwrap();
    let commands: Vec<serde_json::Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        commands
            .iter()
            .filter(|entry| entry["args"][0] == "push")
            .count(),
        2
    );
    assert!(commands.iter().any(|entry| entry["args"][0] == "login"
        && entry["args"][3] == "publisher"
        && entry["args"]
            .as_array()
            .unwrap()
            .iter()
            .any(|arg| arg == "--password-stdin")));
    let output = run("digest");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("digest mismatch"));
}

#[test]
fn browser_and_trusted_workflows_record_steps_without_claiming_publication() {
    let root = tempfile::tempdir().unwrap();
    let workflows = root.path().join(".github/workflows");
    fs::create_dir_all(&workflows).unwrap();
    fs::write(root.path().join("Dockerfile"), "FROM scratch\n").unwrap();
    fs::copy(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/polyglot/.github/workflows/container.yml"),
        workflows.join("container.yml"),
    )
    .unwrap();
    for (registry, route, package, expected_steps) in [
        ("docker-hub", "web", "acme_widgets", 3),
        ("ghcr", "oidc", "acme_polyglot", 1),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_package-registry-manager"))
            .args([
                "--repository",
                root.path().to_str().unwrap(),
                "--offline",
                "setup",
                "--registry",
                registry,
                "--execute",
                "--yes",
                "--no-browser",
                "--container-path",
                route,
            ])
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success(), "{stdout}\n{:?}", output.stderr);
        assert!(!stdout.contains("$ docker"));
        assert!(stdout.contains("Reusable flow:"));
        assert!(!stdout.contains("verified digest"));
        let text = fs::read_to_string(root.path().join(format!(
            ".package-registry-manager/container-flows/{registry}-{package}.json"
        )))
        .unwrap();
        let record: serde_json::Value = serde_json::from_str(&text).unwrap();
        let steps = record["steps"].as_array().unwrap();
        assert_eq!(steps.len(), expected_steps);
        assert!(steps.iter().all(|step| step["completed"] == true));
        if route == "oidc" {
            assert!(text.contains("GITHUB_TOKEN"));
            assert!(text.contains("packages: write"));
            assert!(text.contains("docker/login-action"));
        }
    }
}
