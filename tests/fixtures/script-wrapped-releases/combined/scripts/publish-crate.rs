use std::process::Command;

fn publish(dry_run: bool) {
    let mut command = Command::new("cargo");
    command.arg("publish");
    if dry_run {
        command.arg("--dry-run");
    }
    command.status().unwrap();
}
