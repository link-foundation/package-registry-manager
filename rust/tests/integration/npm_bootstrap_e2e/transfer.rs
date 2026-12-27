use super::{prepare, read_log, setup_command, MockRegistry, TempDir};

#[test]
fn repository_transfer_verifies_new_publisher_before_revoking_old_trust() {
    let temporary = TempDir::new().unwrap();
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let registry = MockRegistry::start(|path| {
        path.starts_with("/npm/")
            .then(|| r#"{"name":"pipeline-app","version":"0.1.0","repository":{"url":"https://github.com/old/pipeline-app"},"_npmUser":{"trustedPublisher":{}}}"#.into())
    });
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &["--no-browser"],
        &[("FAKE_TRANSFER", "1")],
    );
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let log = read_log(&state);
    let commands: Vec<_> = log
        .iter()
        .map(|entry| {
            entry["argv"]
                .as_array()
                .unwrap()
                .iter()
                .map(|arg| arg.as_str().unwrap())
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect();
    let attach = commands
        .iter()
        .position(|command| command.contains("trust github"))
        .unwrap();
    let revoke = commands
        .iter()
        .position(|command| command.contains("trust revoke"))
        .unwrap();
    assert!(commands[attach + 1..revoke]
        .iter()
        .any(|command| command.contains("trust list")));
    assert!(commands[revoke].contains("--id old-id"));
    assert!(commands[revoke + 1..]
        .iter()
        .any(|command| command.contains("trust list")));
    assert_eq!(
        commands
            .iter()
            .filter(|command| command.contains("trust revoke"))
            .count(),
        1
    );
    assert!(!commands
        .iter()
        .any(|command| command.starts_with("npm publish")));
    assert!(state.join("old-revoked").exists());
}

#[test]
fn repository_transfer_failed_attach_preserves_old_publisher() {
    let temporary = TempDir::new().unwrap();
    let Some((repository, state)) = prepare(&temporary) else {
        return;
    };
    let registry = MockRegistry::start(|path| {
        path.starts_with("/npm/")
            .then(|| r#"{"name":"pipeline-app","version":"0.1.0","repository":{"url":"https://github.com/old/pipeline-app"},"_npmUser":{"trustedPublisher":{}}}"#.into())
    });
    let output = setup_command(
        &repository,
        &state,
        &registry,
        &["--no-browser"],
        &[("FAKE_TRANSFER", "1"), ("FAKE_TRUST_GITHUB", "fail")],
    );
    assert!(!output.status.success());
    assert!(!state.join("old-revoked").exists());
    assert!(!read_log(&state).iter().any(|entry| entry["argv"]
        .as_array()
        .unwrap()
        .iter()
        .any(|arg| arg == "revoke")));
}
