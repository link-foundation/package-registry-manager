use regex::Regex;
use std::{fs, path::Path};

/// Verify the release write before it becomes a commit (issue #159).
///
/// The version commit is pushed straight to the default branch by GITHUB_TOKEN,
/// and a push made with GITHUB_TOKEN does not trigger any workflow -- nothing
/// ever lints, formats or tests this commit. Whatever is wrong here ships
/// unreviewed, so the write itself is verified: the changelog actually gained
/// the new version (when fragments were collected), no fragment leaked past
/// this release, and Cargo.lock agrees with the bumped Cargo.toml.
pub(super) fn verify_release_write(
    changelog_file: &str,
    changelog_dir: &str,
    cargo_lock_path: &Path,
    crate_name: &str,
    new_version: &str,
    expect_new_entry: bool,
) -> Result<(), String> {
    if expect_new_entry {
        let changelog = fs::read_to_string(changelog_file).map_err(|e| {
            format!(
                "CHANGELOG verification failed: cannot read {}: {}",
                changelog_file, e
            )
        })?;
        let entry = Regex::new(&format!(
            r"(?m)^## \[{}\] - \d{{4}}-\d{{2}}-\d{{2}}\s*$",
            regex::escape(new_version)
        ))
        .map_err(|e| format!("Failed to build changelog verification regex: {}", e))?;
        if !entry.is_match(&changelog) {
            return Err(format!(
                "CHANGELOG verification failed: {} does not contain a well-formed \
                 '## [{}] - YYYY-MM-DD' entry after collecting the fragments",
                changelog_file, new_version
            ));
        }
    }

    let leftover: Vec<String> = {
        let dir_path = Path::new(changelog_dir);
        match fs::read_dir(dir_path) {
            Ok(entries) => entries
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.path())
                .filter(|path| {
                    path.extension().map_or(false, |ext| ext == "md")
                        && path.file_name().map_or(false, |name| name != "README.md")
                })
                .map(|path| path.to_string_lossy().to_string())
                .collect(),
            Err(_) => Vec::new(),
        }
    };
    if !leftover.is_empty() {
        return Err(format!(
            "CHANGELOG verification failed: fragments were not consumed and would \
             leak into the next release: {}. Empty or malformed fragments must be \
             fixed or removed, not left behind.",
            leftover.join(", ")
        ));
    }

    if cargo_lock_path.exists() {
        let lock = fs::read_to_string(cargo_lock_path).map_err(|e| {
            format!(
                "Cargo.lock verification failed: cannot read {}: {}",
                cargo_lock_path.display(),
                e
            )
        })?;
        let entry = Regex::new(&format!(
            r#"(?m)\[\[package\]\]\s*\nname\s*=\s*"{}"\s*\nversion\s*=\s*"([^"]+)""#,
            regex::escape(crate_name),
        ))
        .map_err(|e| format!("Failed to build Cargo.lock verification regex: {}", e))?;
        if let Some(caps) = entry.captures(&lock) {
            let locked_version = caps.get(1).map_or("", |m| m.as_str());
            if locked_version != new_version {
                return Err(format!(
                    "Cargo.lock verification failed: {} has `{}` at version `{}` but \
                     Cargo.toml was bumped to `{}` -- the lock file disagrees with the \
                     manifest, so the published crate would not match its lock entry",
                    cargo_lock_path.display(),
                    crate_name,
                    locked_version,
                    new_version
                ));
            }
        } else {
            return Err(format!(
                "Cargo.lock verification failed: {} has no [[package]] entry for `{}`",
                cargo_lock_path.display(),
                crate_name
            ));
        }
    }

    Ok(())
}
