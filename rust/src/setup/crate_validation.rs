//! Cargo resolves workspace dependencies even for a dry run.
use super::{CommandOutput, Session, SetupStep, StepKind};
use anyhow::{ensure, Context, Result};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

fn read_lock(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                meta.is_file(),
                "Expected a regular file at {}",
                path.display()
            );
            Ok(Some(fs::read(path)?))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn restore_lock(path: &Path, original: Option<&[u8]>) -> Result<()> {
    let current = read_lock(path)?;
    if current.as_deref() != original {
        if let Some(bytes) = original {
            fs::write(path, bytes)?;
        } else {
            fs::remove_file(path)?;
        }
    }
    Ok(())
}

#[allow(clippy::future_not_send)] // The browser session held across setup steps is not Sync.
impl Session<'_> {
    pub(super) async fn validate_crate(&self, step: &SetupStep) -> Result<CommandOutput> {
        let locate = SetupStep::new(
            "locate-workspace",
            "Locate Cargo workspace",
            StepKind::Check,
            "",
        )
        .command(
            "cargo",
            &["locate-project", "--workspace", "--message-format", "plain"],
        );
        let located = self.capture(&locate).await?;
        if located.code != 0 {
            return Ok(located);
        }
        let manifest = Path::new(located.stdout.trim()).canonicalize()?;
        ensure!(
            manifest.starts_with(self.options.repository.canonicalize()?)
                && manifest.ends_with("Cargo.toml"),
            "Cargo workspace manifest is outside the repository"
        );
        let lock = manifest.with_file_name("Cargo.lock");
        let original = read_lock(&lock)?;
        let result = self.capture(step).await;
        restore_lock(&lock, original.as_deref())
            .context("restoring Cargo.lock after validation")?;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_stale_and_absent_locks() {
        let root = tempfile::tempdir().unwrap();
        let lock = root.path().join("Cargo.lock");
        let stale = b"[[package]]\nname = \"demo\"\nversion = \"0.0.1\"\n";
        fs::write(&lock, stale).unwrap();
        let original = read_lock(&lock).unwrap();
        fs::write(&lock, "[[package]]\nname = \"demo\"\nversion = \"0.1.0\"\n").unwrap();
        restore_lock(&lock, original.as_deref()).unwrap();
        assert_eq!(fs::read(&lock).unwrap(), stale);
        restore_lock(&lock, None).unwrap();
        assert!(!lock.exists());
    }
}
