//! An expected archive checksum, never proof that a stage is ready.
use super::Session;
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

fn checked_sum(sum: &str) -> Result<&str> {
    ensure!(
        sum.len() == 40
            && sum
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "Invalid npm stage archive checksum"
    );
    Ok(sum)
}

impl Session<'_> {
    fn receipt_path(&self) -> Result<PathBuf> {
        let repo = &self.plan.repository;
        let item = &self.plan.package;
        // Keep the key in sync with npm-stage-receipt.mjs.
        let key = serde_json::to_vec(&(
            &repo.root,
            &repo.github_owner,
            &repo.github_repository,
            self.plan.oidc_publisher.as_ref().map(|p| &p.workflow),
            self.plan
                .oidc_publisher
                .as_ref()
                .and_then(|p| p.environment.as_deref()),
            &item.manifest,
            &item.name,
            &item.version,
            std::env::var("PRM_NPM_ACTOR").ok(),
            std::env::var("PRM_REVIEWED_NPM_BUILD").ok(),
        ))?;
        let id = URL_SAFE_NO_PAD.encode(Sha256::digest(key));
        let file = super::default_browser_profile()?
            .with_file_name("npm-stages")
            .join(id);
        if self.options.verbose {
            eprintln!("npm stage receipt: {}", file.display());
        }
        Ok(file)
    }

    pub(super) fn resume_stage(&mut self) -> Result<()> {
        let sum = match std::fs::read_to_string(self.receipt_path()?) {
            Ok(sum) => sum,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        self.values
            .insert("pack_shasum".into(), checked_sum(&sum)?.into());
        self.values.insert("resume_stage".into(), "true".into());
        println!("Resuming npm stage verification without rebuilding or uploading.");
        Ok(())
    }

    pub(super) fn remember_stage(&self) -> Result<()> {
        use std::io::Write as _;
        let path = self.receipt_path()?;
        let dir = path.parent().context("Missing npm stage directory")?;
        let sum = checked_sum(
            self.values
                .get("pack_shasum")
                .context("Missing pack checksum")?,
        )?;
        std::fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(sum.as_bytes())?;
        file.persist_noclobber(path)?;
        Ok(())
    }
}
