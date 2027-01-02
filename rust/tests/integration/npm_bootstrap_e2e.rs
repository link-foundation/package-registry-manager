//! End-to-end npm bootstrap through the binary, with Node.js stand-ins for
//! npm, npx, git, gh, the default-browser openers, and the default-browser
//! queries on PATH and a mock registry.

use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use package_registry_manager::approvals::TWO_FACTOR_HINT;
use serde_json::Value;
use tempfile::TempDir;

use crate::mock_registry::MockRegistry;

fn find_node() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|directory| directory.join("node"))
        .find(|candidate| candidate.is_file())
}

fn copy_tree(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).expect("create fixture directory");
    for entry in fs::read_dir(source).expect("read fixture directory") {
        let entry = entry.expect("read fixture entry");
        let target = destination.join(entry.file_name());
        if entry.path().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).expect("copy fixture file");
        }
    }
}

fn install_fake_tools(node: &Path, state: &Path) -> PathBuf {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures");
    let script = fs::read_to_string(fixtures.join("fake-tools/fake-tool.cjs")).expect("fake tool");
    let bin = state.join("bin");
    fs::create_dir_all(&bin).expect("create fake bin");
    // Pin the prerequisite probe but run isolated bin checks with real Node.
    let wrapper = bin.join("node");
    fs::write(&wrapper, format!(
        "#!{}\n{}", node.display(),
        r"if (process.argv[2] === '--version') console.log('v20.19.4');
else process.exit(require('node:child_process').spawnSync(process.execPath, process.argv.slice(2), {stdio:'inherit'}).status ?? 1);"
    )).expect("write Node wrapper");
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).expect("chmod Node wrapper");
    for tool in [
        "npm",
        "npx",
        "git",
        "gh",
        "open",
        "xdg-open",
        "defaults",
        "xdg-settings",
    ] {
        let file = bin.join(tool);
        fs::write(&file, format!("#!{}\n{script}", node.display())).expect("write fake tool");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).expect("chmod fake tool");
    }
    bin
}

pub struct Run {
    pub stdout: String,
    pub log: Vec<Value>,
}

impl Run {
    pub fn commands(&self) -> Vec<String> {
        step_commands(&self.log)
    }
}

/// The commands of the setup steps, without the prerequisite probes (node,
/// npm, 2FA, and gh versions) that run before the first step.
pub fn step_commands(log: &[Value]) -> Vec<String> {
    log.iter()
        .map(|entry| {
            entry["argv"]
                .as_array()
                .expect("argv")
                .iter()
                .map(|arg| arg.as_str().expect("argument"))
                .collect::<Vec<_>>()
                .join(" ")
        })
        .skip_while(|command| !command.starts_with("npm pkg get"))
        .collect()
}

pub fn read_log(state: &Path) -> Vec<Value> {
    fs::read_to_string(state.join("log.jsonl"))
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).expect("parse log entry"))
        .collect()
}

pub fn setup_command(
    repository: &Path,
    state: &Path,
    registry: &MockRegistry,
    browser: &[&str],
    env: &[(&str, &str)],
) -> Output {
    let path = std::env::join_paths(std::iter::once(state.join("bin")).chain(
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()),
    ))
    .expect("join PATH");
    let mut child = Command::new(env!("CARGO_BIN_EXE_package-registry-manager"))
        .args([
            "--repository",
            repository.to_str().expect("UTF-8 path"),
            "setup",
            "--registry",
            "npm",
            "--execute",
            "--yes",
        ])
        .args(if browser.contains(&"--all") {
            vec![]
        } else {
            vec!["--package", "pipeline-app"]
        })
        .args(browser)
        .envs(registry.env())
        .env("PATH", path)
        // Each mock registry has its own user and publisher receipts.
        .env("HOME", state)
        .env("LOCALAPPDATA", state)
        .env("XDG_STATE_HOME", state)
        .env("FAKE_STATE", state)
        .env(
            "PRM_REVIEWED_BIN_SMOKE",
            "pipeline-app:pipeline-app:--version",
        )
        .envs(env.iter().copied())
        .env_remove("NODE_OPTIONS")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run package-registry-manager");
    // Finite acknowledgements for simulated browser steps and OIDC verification.
    child
        .stdin
        .take()
        .expect("child stdin")
        .write_all("y\n".repeat(16).as_bytes())
        .expect("write acknowledgements");
    child
        .wait_with_output()
        .expect("wait for package-registry-manager")
}

pub fn expire_receipt(state: &Path) {
    let profile = package_registry_manager::profile::default_browser_profile_for(
        std::env::consts::OS,
        |_| Some(state.to_string_lossy().into_owned()),
        state,
    );
    fs::remove_file(
        profile
            .with_file_name("npm-trust")
            .join("pipeline-app.json"),
    )
    .expect("expire the npm publisher receipt");
}

pub fn run_setup(repository: &Path, state: &Path, registry: &MockRegistry) -> Run {
    run_setup_with(repository, state, registry, &["--no-browser"])
}

pub fn run_setup_with(
    repository: &Path,
    state: &Path,
    registry: &MockRegistry,
    browser: &[&str],
) -> Run {
    let output = setup_command(repository, state, registry, browser, &[]);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let log = read_log(state);
    fs::remove_file(state.join("log.jsonl")).expect("reset fake tool log");
    Run { stdout, log }
}

/// A copy of the fixture repository and fake tools, both in `temporary`.
pub fn prepare(temporary: &TempDir) -> Option<(PathBuf, PathBuf)> {
    let Some(node) = find_node() else {
        eprintln!("skipped: node is not on PATH");
        return None;
    };
    let repository = temporary.path().join("pipeline-template");
    copy_tree(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/pipeline-template"),
        &repository,
    );
    let state = temporary.path().join("state");
    install_fake_tools(&node, &state);
    Some((repository, state))
}

/// A registry where the package is published and trusted, so only the sign-in
/// and the checks around it run.
pub fn published_registry() -> MockRegistry {
    MockRegistry::start(|path| {
        path.starts_with("/npm/pipeline-app/")
            .then(|| r#"{"name":"pipeline-app","version":"0.1.0"}"#.to_owned())
    })
}

mod transfer;

#[test]
fn resumes_interrupted_stage_and_waits_for_validation_before_trust() {
    let temporary = TempDir::new().unwrap();
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let staged = state.join("staged");
    let registry = MockRegistry::start(move |path| {
        (path == "/npm/pipeline-app/latest" && staged.exists())
            .then(|| r#"{"name":"pipeline-app","version":"0.0.0-stage"}"#.into())
    });
    let sha = "b".repeat(40);
    let run = || {
        setup_command(
            &repository,
            &state,
            &registry,
            &["--no-browser"],
            &[
                ("FAKE_STAGE", "1"),
                ("PRM_NPM_STAGE", "pipeline-app"),
                ("PRM_NPM_ACTOR", "maintainer"),
                ("PRM_REVIEWED_NPM_BUILD", &sha),
            ],
        )
    };
    let first = run();
    assert!(!first.status.success());
    assert!(state.join("staged").exists(), "{first:?}");
    assert!(!state.join("trusted").exists());
    fs::remove_file(state.join("log.jsonl")).unwrap();

    let resumed = run();
    assert!(resumed.status.success(), "{resumed:?}");
    let commands = step_commands(&read_log(&state));
    let list = "npm stage list pipeline-app --json";
    assert!(
        commands.windows(2).any(|pair| pair == [list, list]),
        "{commands:?}"
    );
    assert!(state.join("trusted").exists());
    for prefix in [
        "git fetch",
        "git worktree",
        "npm ci",
        "npm pack",
        "npm install",
        "npm publish",
        "npm stage publish",
        "npm stage approve",
    ] {
        assert!(
            !commands.iter().any(|cmd| cmd.starts_with(prefix)),
            "{commands:?}"
        );
    }
}

/// A registry where `pipeline-app` appears once the tool polls for the
/// published version.
fn bootstrap_registry(state: &Path) -> MockRegistry {
    let published = state.join("published");
    MockRegistry::start(move |path| {
        // Registry presence changes only after the fake npm upload succeeds,
        // regardless of how many read-only preflight probes run first.
        (path.starts_with("/npm/pipeline-app/") && published.exists())
            .then(|| r#"{"name":"pipeline-app","version":"0.1.0","dist":{"integrity":"sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=="}}"#.to_owned())
    })
}

#[test]
fn runs_the_whole_npm_bootstrap_with_web_sign_in_and_resumes_safely() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let registry = bootstrap_registry(&state);

    let run = run_setup(&repository, &state, &registry);
    let commands = run.commands();
    let worktree = commands
        .iter()
        .find(|command| command.starts_with("git worktree add"))
        .expect("worktree command")
        .split(' ')
        .nth(4)
        .expect("worktree path")
        .to_owned();
    let destination = Path::new(&worktree)
        .parent()
        .expect("destination")
        .display()
        .to_string();
    assert_eq!(
        commands,
        [
            "npm pkg get name version repository".to_owned(),
            "npm whoami".to_owned(),
            "git fetch origin HEAD".to_owned(),
            format!("git worktree add --detach {worktree} FETCH_HEAD"),
            format!("npm pack --ignore-scripts --json --pack-destination {destination}"),
            format!(
                "npm install --no-save --no-package-lock --no-audit --no-fund --ignore-scripts --prefix {destination}/install {destination}/pipeline-app-0.1.0.tgz"
            ),
            format!("npm publish {destination}/pipeline-app-0.1.0.tgz --dry-run --ignore-scripts --access public --provenance=false"),
            "npm login --auth-type=web --browser=false".to_owned(),
            "npm profile get --json".to_owned(),
            format!(
                "npm publish {destination}/pipeline-app-0.1.0.tgz --access public --auth-type=web --browser=false --provenance=false"
            ),
            "npx -y npm@^11.10 trust list pipeline-app --browser=false".to_owned(),
            "gh api --include repos/acme/pipeline-app".to_owned(),
            "gh api --include repos/acme/pipeline-app/actions/workflows/release.yml/runs?event=push&branch=main&per_page=4".to_owned(),
            "gh api --include repos/acme/pipeline-app/actions/workflows/release.yml/runs?event=workflow_dispatch&branch=main&per_page=4".to_owned(),
            "npx -y npm@^11.10 trust github pipeline-app --repo acme/pipeline-app --file release.yml --allow-publish --yes --browser=false".to_owned(),
            "gh secret list --repo acme/pipeline-app --json name".to_owned(),
            format!("git worktree remove --force {worktree}"),
        ]
    );
    let login = run
        .log
        .iter()
        .find(|entry| entry["argv"][1] == "login")
        .expect("login entry");
    assert_eq!(
        (&login["shim"], &login["tty"]),
        (&Value::Bool(true), &Value::Bool(true)),
        "npm sees a TTY on stdout"
    );
    let pack = run
        .log
        .iter()
        .find(|entry| entry["argv"][1] == "pack")
        .expect("pack entry");
    assert!(
        Path::new(pack["cwd"].as_str().expect("cwd")).ends_with(
            Path::new(&destination)
                .file_name()
                .map(|name| Path::new(name).join("worktree"))
                .expect("worktree name")
        ),
        "npm pack runs inside the temporary worktree"
    );
    for line in [
        "Open https://www.npmjs.com/login?next=/login/cli/fake",
        "Open https://www.npmjs.com/auth/cli/fake",
        "Open https://www.npmjs.com/auth/cli/fake-trust",
        "  npm stored the trusted publisher.",
        TWO_FACTOR_HINT,
        "npm publisher settings verified. A release through release.yml remains unverified.",
    ] {
        assert!(run.stdout.lines().any(|output| output == line), "{line}");
    }
    for action in ["Sign in", "Approve"] {
        assert!(
            run.stdout.lines().any(|line| {
                line.strip_prefix(action)
                    .and_then(|rest| rest.strip_prefix(" within about 5 minutes (until "))
                    .is_some_and(|rest| rest.len() == 7 && rest.ends_with(")."))
            }),
            "{action} deadline\n{}",
            run.stdout
        );
    }
    assert!(run.stdout.contains("pipeline-app-0.1.0.tgz: 120 bytes"));
    for line in [
        "  Two-factor authentication is on (auth-and-writes).",
        "  pipeline-app --version: 0.1.0",
        "  The latest release run success: https://github.com/acme/pipeline-app/actions/runs/41",
        "    - Node.js: v20.19.4; needs >=26.14.0 [action needed]",
    ] {
        assert!(
            run.stdout.lines().any(|output| output == line),
            "{line}\n{}",
            run.stdout
        );
    }
    assert!(
        !Path::new(&destination).exists(),
        "temporary files are removed"
    );

    assert!(state.join("session").exists(), "still signed in");

    // A recent successful attachment spares the resumed run another OTP.
    let confirmed = run_setup(&repository, &state, &registry);
    assert!(confirmed
        .stdout
        .contains("already has the requested trusted publisher"));
    assert!(!confirmed
        .log
        .iter()
        .any(|entry| { entry["argv"][0] == "npx" && entry["argv"][3] == "trust" }));

    // Without recent evidence, the kept session still spares another sign-in.
    expire_receipt(&state);
    let resumed = run_setup(&repository, &state, &registry).commands();
    assert!(!resumed
        .iter()
        .any(|command| command.starts_with("npm login")));
    assert!(!resumed
        .iter()
        .any(|command| command.starts_with("npm publish")));
    assert!(!resumed
        .iter()
        .any(|command| command.contains("trust github")));
    assert!(
        resumed.contains(&"npx -y npm@^11.10 trust list pipeline-app --browser=false".to_owned())
    );
}

#[test]
fn requests_a_fresh_login_link_when_npm_falls_back_to_its_username_prompt() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let registry = published_registry();
    let started = Instant::now();
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &["--no-browser", "--sign-out"],
        &[("FAKE_LEGACY_LOGIN", "2")],
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(started.elapsed() < Duration::from_secs(40), "not awaited");
    let commands = step_commands(&read_log(&state));
    let logins = commands
        .iter()
        .filter(|command| command.starts_with("npm login"))
        .count();
    assert_eq!(logins, 3);
    for attempt in [2, 3] {
        let message = format!(
            "npm fell back to its legacy username prompt); requesting a fresh one (attempt {attempt} of 3)."
        );
        assert!(stdout.contains(&message), "{message}\n{stdout}");
    }
    assert!(commands.iter().any(|command| command == "npm logout"));
}

#[test]
fn gives_up_after_three_expired_login_links_with_a_clear_message() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let registry = published_registry();
    let started = Instant::now();
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &["--no-browser"],
        &[("FAKE_LEGACY_LOGIN", "3")],
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(
        stderr.contains(
            "the browser link expired 3 times (npm fell back to its legacy username prompt); re-run the command when you are ready to approve within 5 minutes"
        ),
        "{stderr}"
    );
    assert!(started.elapsed() < Duration::from_secs(60), "not awaited");
}

#[test]
fn reruns_npm_publish_with_a_fresh_approval_link_once_one_expired() {
    assert_publish_attempts("FAKE_EXPIRED_PUBLISH", 2);
}

#[test]
fn stops_for_resume_after_a_done_endpoint_404() {
    assert_publish_attempts("FAKE_DONE_404", 1);
}

fn assert_publish_attempts(scenario: &str, attempts: usize) {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let registry = bootstrap_registry(&state);
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &["--no-browser"],
        &[(scenario, "1")],
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() == (attempts == 2),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let publishes = step_commands(&read_log(&state))
        .iter()
        .filter(|command| command.starts_with("npm publish") && !command.contains("--dry-run"))
        .count();
    assert_eq!(publishes, attempts);
    if attempts == 1 {
        assert!(String::from_utf8_lossy(&output.stderr).contains("Resume setup"));
        return;
    }
    assert!(
        stdout.contains("npm's approval session ended); requesting a fresh one (attempt 2 of 3)."),
        "{stdout}"
    );
}

#[test]
fn opens_approval_links_in_the_application_chosen_with_open_with() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let registry = published_registry();
    let run = run_setup_with(
        &repository,
        &state,
        &registry,
        &["--browser", "default", "--open-with", "xdg-open"],
    );
    let url = "https://www.npmjs.com/login?next=/login/cli/fake";
    assert!(!run.stdout.contains(url), "approval URL leaked to stdout");
    // macOS opens the chosen application with `open -a xdg-open <url>`.
    let is_opener = |entry: &&Value| matches!(entry["argv"][0].as_str(), Some("open" | "xdg-open"));
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut opened = run.log.iter().find(is_opener).cloned();
    while opened.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
        opened = read_log(&state).iter().find(is_opener).cloned();
    }
    let opened = opened.expect("opener ran");
    let argv = opened["argv"].as_array().expect("argv is an array");
    assert!(argv.iter().any(|argument| argument == url), "{argv:?}");
}

#[test]
fn rejects_open_with_together_with_no_browser() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let output = setup_command(
        &repository,
        &state,
        &missing_registry(),
        &["--no-browser", "--open-with", "firefox"],
        &[],
    );
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("--open-with"), "{stderr}");
    assert!(read_log(&state).is_empty(), "nothing runs");
}

/// A registry where `pipeline-app` is missing, for runs that stop before the
/// first publish.
pub fn missing_registry() -> MockRegistry {
    MockRegistry::start(|_| None)
}

/// Runs a setup that must fail, returning its stdout, stderr, and step
/// commands.
pub fn failing_setup(
    repository: &Path,
    state: &Path,
    registry: &MockRegistry,
    env: &[(&str, &str)],
) -> (String, String, Vec<String>) {
    failing_setup_with(repository, state, registry, &["--no-browser"], env)
}

fn failing_setup_with(
    repository: &Path,
    state: &Path,
    registry: &MockRegistry,
    options: &[&str],
    env: &[(&str, &str)],
) -> (String, String, Vec<String>) {
    let output = setup_command(repository, state, registry, options, env);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(!output.status.success(), "{stdout}\n{stderr}");
    (stdout, stderr, step_commands(&read_log(state)))
}

#[test]
fn opens_the_npm_2fa_settings_and_stops_before_publishing_while_2fa_is_off() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let (stdout, stderr, commands) = failing_setup(
        &repository,
        &state,
        &missing_registry(),
        &[("FAKE_TFA", "off")],
    );
    assert!(
        stderr.contains("two-factor authentication is still off"),
        "{stderr}"
    );
    assert!(stdout
        .lines()
        .any(|line| line == "Open https://docs.npmjs.com/configuring-two-factor-authentication/"));
    assert_eq!(
        commands
            .iter()
            .filter(|command| *command == "npm profile get --json")
            .count(),
        2
    );
    for prefix in ["npm publish", "npx"] {
        assert!(
            !commands
                .iter()
                .any(|command| command.starts_with(prefix) && !command.contains("--dry-run")),
            "{prefix}"
        );
    }
}

#[test]
fn reports_npm_pack_corrections_and_stops_when_a_bin_was_removed() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let (stdout, stderr, commands) = failing_setup(
        &repository,
        &state,
        &missing_registry(),
        &[("FAKE_PACK_WARNINGS", "1")],
    );
    assert!(
        stderr.contains("packed package.json has no bin pipeline-app"),
        "{stderr}"
    );
    for line in [
        r#"    npm warn pack "bin[pipeline-app]" script name bin/cli.js was invalid and removed"#,
        "    npm warn pack npm auto-corrected some errors in your package.json when publishing.",
    ] {
        assert!(stdout.lines().any(|output| output == line), "{stdout}");
    }
    assert!(!stdout.contains("pkg fix"), "never suggests npm pkg fix");
    assert!(commands
        .iter()
        .any(|command| command.starts_with("npm install")));
    assert!(!commands
        .iter()
        .any(|command| command.starts_with("npm publish") || command.starts_with("npm pkg fix")));
}

#[test]
fn signs_out_with_sign_out_and_removes_the_worktree_when_a_middle_step_fails() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    // npm trust github fails, so verify-trusted-publisher fails (#24).
    let (_, stderr, commands) = failing_setup_with(
        &repository,
        &state,
        &bootstrap_registry(&state),
        &["--no-browser", "--sign-out"],
        &[("FAKE_TRUST_GITHUB", "fail")],
    );
    assert!(
        stderr.contains("npm does not list a trusted publisher for the package"),
        "{stderr}"
    );
    let failed = commands
        .iter()
        .rposition(|command| command == "npx -y npm@^11.10 trust list pipeline-app --browser=false")
        .expect("verify-trusted-publisher ran");
    assert_eq!(commands[failed + 1], "npm logout", "{commands:?}");
    let worktree = commands[failed + 2]
        .strip_prefix("git worktree remove --force ")
        .expect("the worktree is removed");
    assert!(!Path::new(worktree).exists(), "temporary files are removed");
}

#[test]
fn stops_when_an_installed_bin_fails_to_run_with_version() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let (_, stderr, _) = failing_setup(
        &repository,
        &state,
        &missing_registry(),
        &[("FAKE_BIN_FAILS", "1")],
    );
    assert!(
        stderr.contains("bin pipeline-app (bin/cli.js) exited with status 1"),
        "{stderr}"
    );
}

#[test]
fn stops_when_an_installed_bin_runs_without_printing_its_version() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let (_, stderr, _) = failing_setup(
        &repository,
        &state,
        &missing_registry(),
        &[("FAKE_BIN_SILENT", "1")],
    );
    assert!(
        stderr.contains("bin pipeline-app (bin/cli.js) printed nothing when run with --version"),
        "{stderr}"
    );
}

#[test]
fn packs_and_installs_the_tarball_with_npm_12_pack_output() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    // The failing bin stops the run right after the tarball was installed.
    let (stdout, stderr, _) = failing_setup(
        &repository,
        &state,
        &missing_registry(),
        &[("FAKE_PACK_JSON", "object"), ("FAKE_BIN_FAILS", "1")],
    );
    assert!(
        stderr.contains("bin pipeline-app (bin/cli.js) exited with status 1"),
        "{stderr}"
    );
    assert!(
        stdout.lines().any(|line| line
            == "  pipeline-app-0.1.0.tgz: 120 bytes packed, 300 bytes unpacked, 1 files"),
        "{stdout}"
    );
}

#[test]
fn reruns_the_release_npm_refused_before_trust_and_watches_the_rerun() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    // The trusted release appears once the failed jobs were re-run.
    let log = state.join("log.jsonl");
    let registry = MockRegistry::start(move |path| {
        if !path.starts_with("/npm/pipeline-app/") {
            return None;
        }
        let rerun = fs::read_to_string(&log)
            .unwrap_or_default()
            .contains(r#""run","rerun""#);
        Some(if rerun {
            r#"{"name":"pipeline-app","version":"0.1.1","_npmUser":{"trustedPublisher":{"id":"github"}},"dist":{"attestations":{}}}"#.to_owned()
        } else {
            r#"{"name":"pipeline-app","version":"0.1.0"}"#.to_owned()
        })
    });
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &["--no-browser", "--verify-release"],
        &[("FAKE_RELEASE_RUN", "failed-publish")],
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let commands = step_commands(&read_log(&state));
    for command in [
        "gh run view 42 --repo acme/pipeline-app --log-failed",
        "gh run rerun 42 --repo acme/pipeline-app --failed",
        "gh run watch 42 --repo acme/pipeline-app --exit-status",
    ] {
        assert!(commands.iter().any(|item| item == command), "{command}");
    }
    assert!(
        !commands
            .iter()
            .any(|command| command.starts_with("gh workflow run")),
        "the re-run is watched instead of a new dispatch"
    );
    assert!(stdout.contains("E404/invalid-publisher"), "{stdout}");
}

#[test]
fn scoped_npm_setup_skips_unrelated_pages_deployments() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    fs::write(
        repository.join(".github/workflows/docs.yml"),
        "on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/deploy-pages@v5\n",
    ).unwrap();
    let output = setup_command(
        &repository,
        &state,
        &published_registry(),
        &["--no-browser"],
        &[("FAKE_PAGES", "missing")],
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let commands = step_commands(&read_log(&state));
    assert!(commands
        .iter()
        .any(|c| c.contains("repos/acme/pipeline-app")));
    assert!(!commands.iter().any(|c| c.contains("pipeline-app/pages")));
}

#[test]
fn enables_github_pages_for_a_workflow_that_deploys_there() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let release = repository.join(".github/workflows/release.yml");
    let mut contents = fs::read_to_string(&release).unwrap();
    contents.push_str("\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/deploy-pages@v5\n");
    fs::write(release, contents).expect("add a deployment to the publishing workflow");
    let registry = published_registry();
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &["--no-browser"],
        &[("FAKE_PAGES", "missing")],
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let commands = step_commands(&read_log(&state));
    let pages = commands
        .iter()
        .filter(|command| command.starts_with("gh api") && !command.contains("/actions/"))
        .collect::<Vec<_>>();
    assert_eq!(
        pages,
        [
            "gh api --include repos/acme/pipeline-app",
            "gh api repos/acme/pipeline-app/pages",
            "gh api -X POST repos/acme/pipeline-app/pages -f build_type=workflow",
        ]
    );
    assert!(
        stdout.contains(
            "  GitHub Pages is not enabled, so the workflow's deployment fails with Not Found."
        ),
        "{stdout}"
    );
}

#[test]
fn naming_refusal_on_stderr_retains_npm_session_for_renamed_retry() {
    let temporary = TempDir::new().expect("create temporary directory");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let registry = MockRegistry::start(|_| None);
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &["--no-browser"],
        &[("FAKE_NPM_NAMING_REFUSAL", "1")],
    );
    assert!(!output.status.success());
    let diagnostic = String::from_utf8_lossy(&output.stderr);
    assert!(
        diagnostic.contains("may be refused as too similar to existing 'rc-upload'"),
        "{diagnostic}"
    );
    assert!(
        diagnostic.contains("currently free alternatives: @acme/pipeline-app"),
        "{diagnostic}"
    );
    assert!(!step_commands(&read_log(&state)).contains(&"npm logout".to_owned()));
}

#[test]
fn browser_npm_login_and_approval_reuse_the_dedicated_profile() {
    if std::env::var("PRM_BROWSER_SMOKE").as_deref() != Ok("1") {
        return;
    }
    let temporary = TempDir::new().expect("temporary browser fixture");
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let markers = state.clone();
    let registry = MockRegistry::start(move |path| {
        if matches!(path, "/browser-login" | "/browser-approval") {
            fs::write(markers.join(&path[1..]), "").unwrap();
            return Some("{}".into());
        }
        path.starts_with("/npm/pipeline-app/")
            .then(|| r#"{"name":"pipeline-app","version":"0.1.0"}"#.to_owned())
    });
    let profile = temporary.path().join("dedicated-profile");
    let login = format!("{}/browser-login", registry.base);
    let approval = format!("{}/browser-approval", registry.base);
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &[
            "--browser",
            "default",
            "--browser-profile",
            profile.to_str().unwrap(),
        ],
        &[
            ("FAKE_WAIT_FOR_BROWSER", "1"),
            ("FAKE_NPM_LOGIN_URL", &login),
            ("FAKE_NPM_APPROVAL_URL", &approval),
        ],
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(profile.exists());
    let requests = registry.requests();
    assert!(requests.iter().any(|path| path == "/browser-login"));
    assert!(requests.iter().any(|path| path == "/browser-approval"));
    assert!(!read_log(&state)
        .iter()
        .any(|entry| { matches!(entry["argv"][0].as_str(), Some("open" | "xdg-open")) }));
}
