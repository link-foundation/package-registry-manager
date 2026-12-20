use std::process::Command;

fn check() {
    let mut command = Command::new("cargo");
    command.arg("publish");
    command.arg("--dry-run");
    command.status().unwrap();
}
