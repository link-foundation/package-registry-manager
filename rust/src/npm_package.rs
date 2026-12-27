//! Checks of the packed npm tarball and of `npm trust` answers.
//!
//! Before the first publish: npm's pack warnings, the packed bin entries, and
//! each installed bin run with `--version`, which must print the version.

use std::io::{self, Write};
use std::path::Path;

use anyhow::{bail, Context, Result};
use command_stream::StreamingRunner;
use regex::Regex;
use serde_json::Value;

use crate::auth_urls::ANSI_PATTERN;

/// npm's rejection of a publish from a workflow it does not trust.
pub const PUBLISH_REJECTED: &str = r"(?i)(npm|crates\.io|PyPI|NuGet|RubyGems|JSR|GHCR|Docker Hub|Maven Central|Packagist|Go Modules|VSCode Marketplace) (?:rejected|refused) the OIDC (?:package |token )?exchange(?: for ([^\s()]+))?[ \t]*\((?:400|401|403|404)\)|trusted publisher[^\n]*(?:does not match|mismatch)|(?:invalid|unregistered)[-_ ](?:publishing[-_ ])?publisher";

/// Match the registry and exact package in the same preflight diagnostic.
#[must_use]
pub fn rejected_for(output: &str, registry: &str, package: &str) -> bool {
    let pattern = regex::Regex::new(PUBLISH_REJECTED).expect("valid OIDC diagnostic");
    let key = |s: &str| s.to_ascii_lowercase().replace(['.', ' ', '-'], "");
    output.lines().any(|line| {
        pattern.captures(line).is_some_and(|m| {
            m.get(1).map_or_else(
                || !line.to_ascii_lowercase().contains("exchange"),
                |s| key(s.as_str()) == key(registry),
            ) && m.get(2).is_none_or(|s| s.as_str() == package)
        })
    })
}

/// Whether `npm trust list` output, human-readable or JSON, names a trusted
/// publisher.
#[must_use]
pub fn lists_trusted_publisher(output: &str) -> bool {
    let ansi = Regex::new(ANSI_PATTERN).expect("static pattern must compile");
    let listed = Regex::new(r#"(?m)^\s*(?:id|type|file):\s*\S|"(?:id|type|file)"\s*:"#)
        .expect("static pattern must compile");
    listed.is_match(&ansi.replace_all(output, ""))
}

/// Whether `npm trust github` reported that the registry stored the publisher,
/// which verifies it without a second 2FA-gated `npm trust list` (#24).
#[must_use]
pub fn trust_created(output: &str) -> bool {
    crate::approvals::trust_stored(output)
}

/// npm's warnings from `npm pack`, such as fields it auto-corrected or removed
/// from the packed package.json, without npm's advice to run its fixer, which
/// rewrites package.json in place.
#[must_use]
pub fn pack_warnings(stderr: &str) -> Vec<String> {
    let ansi = Regex::new(ANSI_PATTERN).expect("static pattern must compile");
    let warning = Regex::new(r"(?i)^npm warn").expect("static pattern must compile");
    let advice = Regex::new(r#"(?i)\s*Please run "npm pkg fix"[^.]*\.?"#)
        .expect("static pattern must compile");
    let fixer = Regex::new(r"(?i)npm pkg fix").expect("static pattern must compile");
    stderr
        .split('\n')
        .map(|line| ansi.replace_all(line, "").trim().to_owned())
        .filter(|line| warning.is_match(line))
        .map(|line| advice.replace(&line, "").trim().to_owned())
        .filter(|line| !fixer.is_match(line))
        .collect()
}

/// Prints npm's pack warnings and whether npm changed the packed package.json.
pub fn report_pack_warnings(stderr: &str) {
    let warnings = pack_warnings(stderr);
    if warnings.is_empty() {
        return;
    }
    println!("  npm warned while packing:");
    for line in &warnings {
        println!("    {line}");
    }
    let changed =
        Regex::new(r"(?i)corrected|invalid and removed").expect("static pattern must compile");
    if warnings.iter().any(|line| changed.is_match(line)) {
        println!(
            "  npm changed the packed package.json; correct these fields in package.json itself."
        );
    }
}

/// Top-level repository directories of development files: CI, tests, and
/// editor and build state, which belong in no published package.
const DEVELOPMENT_DIRECTORIES: [&str; 11] = [
    ".changeset",
    ".github",
    ".husky",
    ".idea",
    ".vscode",
    "__tests__",
    "coverage",
    "experiments",
    "target",
    "test",
    "tests",
];

/// The development directories a packed tarball contains, as `name/`, which
/// a package.json without a `files` allowlist lets in.
#[must_use]
pub fn development_directories(packed: &Value) -> Vec<String> {
    let mut found: Vec<String> = packed["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|file| file["path"].as_str()?.split_once('/'))
        .map(|(top, _)| top)
        .filter(|top| DEVELOPMENT_DIRECTORIES.contains(top))
        .map(|top| format!("{top}/"))
        .collect();
    found.sort();
    found.dedup();
    found
}

/// The first package in `npm pack --json` output: an array before npm 12, an
/// object keyed by package name since.
///
/// # Errors
/// Fails when the output is not JSON or names no package.
pub fn packed_entry(output: &str) -> Result<Value> {
    let parsed: Value =
        serde_json::from_str(output.trim()).context("npm pack printed invalid JSON")?;
    let packed = match parsed {
        Value::Array(items) => items.into_iter().next(),
        Value::Object(entries) => entries.into_iter().next().map(|(_, packed)| packed),
        _ => None,
    };
    packed.context("npm pack printed no package")
}

/// The `bin` entries of a package.json as `(name, file)` pairs; a string `bin`
/// is named after the unscoped package name.
#[must_use]
pub fn bin_entries(manifest: &Value) -> Vec<(String, String)> {
    match &manifest["bin"] {
        Value::String(file) => {
            let name = manifest["name"].as_str().unwrap_or_default();
            let unscoped = if name.starts_with('@') {
                name.split_once('/').map_or(name, |(_, rest)| rest)
            } else {
                name
            };
            vec![(unscoped.to_owned(), file.clone())]
        }
        Value::Object(entries) => entries
            .iter()
            .map(|(name, file)| {
                let file = match file {
                    Value::String(file) => file.clone(),
                    other => other.to_string(),
                };
                (name.clone(), file)
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn read_manifest(file: &Path) -> Result<Value> {
    let text = std::fs::read_to_string(file)
        .with_context(|| format!("could not read {}", file.display()))?;
    serde_json::from_str(&text).with_context(|| format!("{} is not valid JSON", file.display()))
}

/// Compares the bin entries of the packed package.json, installed under
/// `prefix`, with the source package.json in `source`, then runs each
/// installed bin with `--version`.
///
/// # Errors
/// Fails when npm removed a bin while packing, or a bin exits with an error.
pub async fn verify_bins(source: &Path, prefix: &Path, name: &str, verbose: bool) -> Result<()> {
    let source = read_manifest(&source.join("package.json"))?;
    let root = name
        .split('/')
        .fold(prefix.join("node_modules"), |path, part| path.join(part));
    // npm extracts the tarball's package/package.json unchanged.
    let installed = read_manifest(&root.join("package.json"))?;
    if installed["name"] != name
        || installed["version"] != source["version"]
        || !installed["version"].is_string()
    {
        bail!("Installed package identity/version mismatch");
    }
    let packed = bin_entries(&installed);
    let removed = bin_entries(&source)
        .into_iter()
        .filter(|(bin, _)| !packed.iter().any(|(packed, _)| packed == bin))
        .map(|(bin, _)| bin)
        .collect::<Vec<_>>();
    if !removed.is_empty() {
        bail!(
            "the packed package.json has no bin {}; npm removed it while packing, so correct the bin entries in package.json before the first publish",
            removed.join(", ")
        );
    }
    if packed.is_empty() {
        println!("  The package has no bin entries.");
    }
    let unsupported = Regex::new(
        r"(?i)(unexpected|unknown|unsupported|unrecognized|invalid) (argument|option|flag)[^\n]*--version",
    )?;
    for (bin, file) in &packed {
        let target = root.join(file).canonicalize()?;
        let link = prefix.join("node_modules").join(".bin").join(bin);
        if !target.starts_with(root.canonicalize()?)
            || !bin_entries(&source).contains(&(bin.clone(), file.clone()))
            || if cfg!(windows) {
                !std::fs::read_to_string(link.with_file_name(format!("{bin}.cmd")))?
                    .replace('\\', "/")
                    .contains(&format!("../{name}/{}", file.trim_start_matches("./")))
            } else {
                link.canonicalize()? != target
            }
        {
            bail!("Incorrect installed bin link for {bin}");
        }
        for flag in ["--version", "--help"] {
            // Windows links bins as .cmd shims, which cannot run without a shell.
            let (program, args) = if cfg!(windows) {
                (
                    "node".into(),
                    vec![root.join(file).into_os_string(), flag.into()],
                )
            } else {
                (
                    prefix
                        .join("node_modules")
                        .join(".bin")
                        .join(bin)
                        .into_os_string(),
                    vec![flag.into()],
                )
            };
            if verbose {
                eprintln!(
                    "+ (cd {} && {} {flag})",
                    prefix.display(),
                    Path::new(&program).display()
                );
            }
            // A bin that cannot be started reports 127, as a shell would.
            let (code, stdout, stderr) = match StreamingRunner::from_argv(program, args)
                .cwd(prefix)
                .collect()
                .await
            {
                Ok(result) => (
                    result.code,
                    result.stdout.to_string(),
                    result.stderr.to_string(),
                ),
                Err(error) => (127, String::new(), format!("{error}\n")),
            };
            if code != 0
                && flag == "--version"
                && unsupported.is_match(&format!("{stdout}\n{stderr}"))
            {
                continue;
            }
            if verbose || code != 0 {
                io::stdout().write_all(stdout.as_bytes())?;
                io::stderr().write_all(stderr.as_bytes())?;
            }
            if code != 0 {
                bail!(
                "bin {bin} ({file}) exited with status {code} when run with {flag} from the installed tarball"
            );
            }
            // A bin whose entry point never runs exits 0 without output.
            let output = match stdout.trim() {
                "" => stderr.trim(),
                text => text,
            };
            if output.is_empty() {
                bail!(
                "bin {bin} ({file}) printed nothing when run with {flag} from the installed tarball; make sure it runs when started through the node_modules/.bin symlink"
            );
            }
            println!(
                "  {bin} {flag}: {}",
                output.lines().next().unwrap_or_default()
            );
            break;
        }
    }
    Ok(())
}
