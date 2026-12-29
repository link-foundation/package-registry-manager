//! Read only the selected checkout's fetch URLs. Never forward raw Git output.
use std::{path::Path, process::Command};

pub fn origin(root: &Path) -> Result<Option<String>, &'static str> {
    if !root.join(".git").exists() {
        return Ok(None);
    }
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args(args)
            .current_dir(root)
            .env("GIT_DIR", ".git")
            .output()
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
    };
    let value = if let Some(list) = git(&["remote"]) {
        let names = list.lines().collect::<Vec<_>>();
        let remote = if names.contains(&"origin") {
            "origin"
        } else {
            match names.as_slice() {
                [] => return Err("No Git remote configured."),
                [name] => *name,
                _ => return Err("Ambiguous Git remotes. Configure origin."),
            }
        };
        git(&["remote", "get-url", "--all", "--", remote])
    } else {
        // File-only snapshots from organization scans have no object database.
        git(&[
            "config",
            "--file",
            ".git/config",
            "--get-all",
            "remote.origin.url",
        ])
    }
    .unwrap_or_default();
    let mut urls = value.lines();
    let first = urls.next().ok_or("No Git remote configured.")?;
    if urls.any(|url| url != first) {
        return Err("Ambiguous Git remote URLs. Configure one origin.");
    }
    Ok(Some(first.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn linked_checkout_and_submodule() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let git = |args: &[&str]| {
            assert!(Command::new("git")
                .args(args)
                .current_dir(root)
                .output()
                .unwrap()
                .status
                .success());
        };
        git(&["init", "-q"]);
        std::fs::write(
            root.join("package.json"),
            r#"{"name":"library","version":"1.0.0"}"#,
        )
        .unwrap();
        git(&["add", "package.json"]);
        git(&[
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "fixture",
        ]);
        assert!(origin(root).is_err());
        git(&[
            "remote",
            "add",
            "upstream",
            "git@github.com:fork/library.git",
        ]);
        let mut remote = reqwest::Url::parse("https://github.com/acme/library.git").unwrap();
        remote.set_username("user").unwrap();
        remote.set_password(Some("private-value")).unwrap();
        git(&["remote", "add", "origin", remote.as_str()]);
        git(&["worktree", "add", "--detach", "linked", "HEAD"]);
        git(&[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            root.to_str().unwrap(),
            "sub",
        ]);
        git(&[
            "-C",
            "sub",
            "remote",
            "set-url",
            "origin",
            "git@github.com:acme/library.git",
        ]);
        for name in ["linked", "sub", "."] {
            let data = crate::discovery::inspect_repository(&root.join(name)).unwrap();
            assert_eq!(data.repository.github_owner.as_deref(), Some("acme"));
            assert_eq!(
                data.repository.github_repository.as_deref(),
                Some("library")
            );
            assert!(!serde_json::to_string(&data)
                .unwrap()
                .contains("private-value"));
        }
        git(&[
            "remote",
            "set-url",
            "--add",
            "origin",
            "https://github.com/other/library",
        ]);
        assert!(origin(root).is_err());
    }
}
