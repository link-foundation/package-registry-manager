//! Commit-keyed checkpoints for read-only account inspection.
use crate::organization_scan::{ScanStatus, ScannedRepository};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
pub struct Record {
    pub item: ScannedRepository,
    pub findings: Vec<Value>,
}

pub fn checkpoint_path(
    directory: &Path,
    scope: &str,
    account: &str,
    offline: bool,
    verbose: bool,
    slug: &str,
) -> PathBuf {
    let mode = match (offline, verbose) {
        (true, false) => "offline",
        (true, true) => "offline-verbose",
        (false, false) => "online",
        (false, true) => "online-verbose",
    };
    directory
        .join(format!("v1-rust-{scope}-{}", account.to_ascii_lowercase()))
        .join(mode)
        .join(format!(
            "{}.json",
            slug.replace('/', "--").to_ascii_lowercase()
        ))
}

pub fn read(target: &Path, slug: &str, commit: &str) -> Result<Option<Record>> {
    let data = match fs::read(target) {
        Ok(data) => data,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let Ok(record): std::result::Result<Record, _> = serde_json::from_slice(&data) else {
        eprintln!("{slug} checkpoint is unreadable; rescanning");
        return Ok(None);
    };
    Ok((record.item.repository == slug
        && record.item.commit.as_deref() == Some(commit)
        && record.item.status == Some(ScanStatus::Complete)
        && record.item.inspection.is_some())
    .then_some(record))
}

pub fn write(target: &Path, item: &ScannedRepository, findings: &[Value]) -> Result<()> {
    if item.commit.is_none() || item.status != Some(ScanStatus::Complete) {
        return Ok(());
    }
    let parent = target.parent().expect("checkpoint parent");
    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(parent)?;
    let staging = tempfile::NamedTempFile::new_in(parent)?;
    let mut item = item.clone();
    if let Some(inspection) = &mut item.inspection {
        inspection.repository.root = format!("https://github.com/{}", item.repository);
    }
    serde_json::to_writer(
        staging.as_file(),
        &Record {
            item,
            findings: findings.to_vec(),
        },
    )?;
    staging.persist(target)?;
    Ok(())
}
