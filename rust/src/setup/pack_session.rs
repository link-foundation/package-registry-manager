//! Review the packed identity and files before bootstrap.
use super::{bail, json_text, PathBuf, Result, Session};
use crate::npm_package::{development_directories, packed_entry};

impl Session<'_> {
    pub(super) fn record_pack(&mut self, output: &str, cwd: &std::path::Path) -> Result<()> {
        let packed = packed_entry(output)?;
        if packed["name"].as_str() != Some(&self.plan.package.name)
            || self
                .plan
                .package
                .version
                .as_deref()
                .is_some_and(|version| packed["version"].as_str() != Some(version))
        {
            bail!("bootstrap ref package identity/version differs from inspection; inspect the selected ref again before publication");
        }
        for file in packed["files"].as_array().into_iter().flatten() {
            println!(
                "  {:>8}  {}",
                json_text(&file["size"]),
                json_text(&file["path"])
            );
        }
        let filename = json_text(&packed["filename"]);
        println!(
            "  {filename}: {} bytes packed, {} bytes unpacked, {} files",
            json_text(&packed["size"]),
            json_text(&packed["unpackedSize"]),
            json_text(&packed["entryCount"])
        );
        let development = development_directories(&packed);
        if !development.is_empty() {
            bail!(
                "the package would publish repository development files ({}); add a \"files\" \
                 allowlist to package.json, commit it to the published ref, and re-run. Nothing \
                 was published.",
                development.join(", ")
            );
        }
        let destination = self
            .values
            .get("pack_destination")
            .map_or_else(|| self.options.repository.to_path_buf(), PathBuf::from);
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(cwd.join("package.json"))?)?;
        validate_exports(&manifest["exports"], &packed)?;
        let hash = digest(&destination.join(&filename))?;
        if packed["integrity"]
            .as_str()
            .is_some_and(|expected| expected != hash)
        {
            bail!("Packed artifact SHA-512 mismatch");
        }
        println!("  {hash}");
        if let Some(sum) = packed["shasum"].as_str() {
            self.values.insert("pack_shasum".into(), sum.into());
        }
        self.values.insert("pack_digest".into(), hash);
        self.values.insert(
            "tarball".to_owned(),
            destination.join(&filename).to_string_lossy().into_owned(),
        );
        self.values
            .insert("version".to_owned(), json_text(&packed["version"]));
        Ok(())
    }
}

pub(super) fn digest(path: &std::path::Path) -> Result<String> {
    use base64::Engine as _;
    use sha2::{Digest, Sha512};
    let mut file = std::fs::File::open(path)?;
    let mut hash = Sha512::new();
    let mut buffer = [0_u8; 8192];
    loop {
        let size = std::io::Read::read(&mut file, &mut buffer)?;
        if size == 0 {
            break;
        }
        hash.update(&buffer[..size]);
    }
    Ok(format!(
        "sha512-{}",
        base64::engine::general_purpose::STANDARD.encode(hash.finalize())
    ))
}

fn validate_exports(target: &serde_json::Value, packed: &serde_json::Value) -> Result<()> {
    use serde_json::Value;
    match target {
        Value::Null => (),
        Value::Array(entries) => {
            for item in entries {
                validate_exports(item, packed)?;
            }
        }
        Value::Object(entries) => {
            for item in entries.values() {
                validate_exports(item, packed)?;
            }
        }
        Value::String(file) if file.starts_with("./") && !file.split('/').any(|s| s == "..") => {
            let body = file[2..]
                .split('*')
                .map(regex::escape)
                .collect::<Vec<_>>()
                .join(".+");
            let pattern = regex::Regex::new(&format!("^{body}$"))?;
            if !packed["files"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|entry| entry["path"].as_str().is_some_and(|s| pattern.is_match(s)))
            {
                bail!("Missing packed export {file}. Build the generated files and check the package files allowlist before publishing.");
            }
        }
        _ => bail!("Invalid package export target"),
    }
    Ok(())
}

pub(super) fn prepare_build(cwd: &std::path::Path, worktree: Option<&String>) -> Result<()> {
    let manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(cwd.join("package.json"))?)?;
    let hooks = crate::npm_package::build_hooks(&manifest);
    if hooks.is_empty() {
        return Ok(());
    }
    let pin = std::env::var("PRM_REVIEWED_NPM_BUILD").unwrap_or_default();
    let head = std::process::Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(cwd)
        .output()?;
    if !head.status.success()
        || pin.is_empty()
        || String::from_utf8_lossy(&head.stdout).trim() != pin
        || !cwd
            .canonicalize()?
            .starts_with(std::fs::canonicalize(worktree.map_or("", String::as_str))?)
    {
        bail!("Review {hooks:?} and dependencies, then set PRM_REVIEWED_NPM_BUILD to the full reviewed commit SHA to build in the disposable worktree.");
    }
    let run = |args: &[&str]| -> Result<()> {
        if !std::process::Command::new(crate::auth_urls::resolve_program("npm"))
            .args(args)
            .current_dir(cwd)
            .status()?
            .success()
        {
            bail!("Reviewed npm build failed");
        }
        Ok(())
    };
    run(&["ci", "--ignore-scripts"])?;
    for hook in hooks {
        run(&["run", "--ignore-scripts", hook])?;
    }
    Ok(())
}

pub(super) fn check_fetched_build(plan: &crate::SetupPlan) -> Result<String> {
    let git = |args: &[&str]| -> Result<String> {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(&plan.repository.root)
            .output()?;
        if !output.status.success() {
            bail!("Cannot inspect the fetched npm build revision");
        }
        Ok(String::from_utf8(output.stdout)?.trim().to_owned())
    };
    let sha = git(&["rev-parse", "--verify", "FETCH_HEAD^{commit}"])?;
    if plan.package.audit.contains_key("generated_alias")
        || plan.package.audit.contains_key("generated_artifact")
    {
        return Ok(sha);
    }
    let manifest = serde_json::from_str(&git(&[
        "show",
        &format!("{sha}:{}", plan.package.manifest),
    ])?)?;
    let hooks = crate::npm_package::build_hooks(&manifest);
    if !hooks.is_empty() && std::env::var("PRM_REVIEWED_NPM_BUILD").as_ref() != Ok(&sha) {
        bail!("Fetched revision differs from build review. Review {hooks:?} and dependencies, then resume with PRM_REVIEWED_NPM_BUILD={sha}.");
    }
    Ok(sha)
}

#[cfg(test)]
mod tests {
    use super::validate_exports;
    use serde_json::json;

    #[test]
    fn generated_workers_and_wildcard_assets_must_be_packed() {
        let exports = json!({"./icons/*":"./dist/*.svg","./network":{"browser":"./worker.js","default":"./worker.cjs"}});
        let mut package = json!({"files":[]});
        for path in ["dist/star.svg", "worker.js", "worker.cjs"] {
            assert!(validate_exports(&exports, &package).is_err());
            package["files"]
                .as_array_mut()
                .unwrap()
                .push(json!({"path":path}));
        }
        validate_exports(&exports, &package).unwrap();
    }
}
