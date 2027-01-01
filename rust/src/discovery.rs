use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use regex::Regex;
use serde_json::Value as JsonValue;
use toml::Value as TomlValue;

use crate::containers::{container_packages, CONTAINER_FILES};
use crate::model::{Inspection, Package, Registry, RepositoryInfo, Skipped};
use crate::pages::pages_workflow;
use crate::publishers::{
    detect_publisher, release_evidence, token_secret_warning, token_secrets, Publisher,
    TRUSTED_REGISTRIES,
};
use crate::skips::{
    ignore_reason, ignored_by, read_ignore_list, referenced_by_workflow, test_directory,
    test_directory_reason,
};
use crate::workflows::{read_workflows, Workflow};

const IGNORED_DIRECTORIES: &[&str] = &[
    ".git",
    ".package-registry-manager",
    ".venv",
    "node_modules",
    "target",
    "vendor",
];

/// Options that shape repository inspection.
#[derive(Debug, Clone, Copy, Default)]
pub struct InspectOptions {
    /// List the manifests that inspection left out under `skipped`.
    pub include_skipped: bool,
}

/// Inspect a repository without running package-manager commands.
pub fn inspect_repository(root: &Path) -> Result<Inspection> {
    inspect_repository_with(root, InspectOptions::default())
}

/// Inspect a repository with explicit options. Manifests in test and example
/// directories, or matched by the ignore list, are left out.
pub fn inspect_repository_with(root: &Path, options: InspectOptions) -> Result<Inspection> {
    inspect_repository_recovering(root, options, None)
}

/// Callback receiving the manifest path and a recoverable parsing error.
pub type ManifestErrorHandler<'a> = dyn FnMut(&str, &str) + 'a;

/// Inspect an account snapshot, reporting malformed manifests while keeping valid peers.
pub fn inspect_repository_recovering(
    root: &Path,
    options: InspectOptions,
    mut on_error: Option<&mut ManifestErrorHandler<'_>>,
) -> Result<Inspection> {
    let root = root
        .canonicalize()
        .with_context(|| format!("repository does not exist: {}", root.display()))?;
    let mut manifests = Vec::new();
    let mut dockerfiles = Vec::new();
    collect_manifests(&root, &mut manifests, &mut dockerfiles)?;
    manifests.sort();
    manifests.retain(|path| {
        path.file_name().and_then(|name| name.to_str()) != Some("setup.py")
            || !path.with_file_name("pyproject.toml").is_file()
    });

    let mut workflows = read_workflows(&root)?;
    for workflow in &mut workflows {
        crate::publishers::evidence::expand(&root, workflow);
    }
    let ignore = read_ignore_list(&root)?;
    let config = crate::audit_config::read(&root)?;
    let mut skipped = Vec::new();
    let ignored = |manifest: &str, skipped: &mut Vec<Skipped>| {
        ignored_by(&ignore, manifest).is_some_and(|pattern| {
            skipped.push(Skipped {
                manifest: manifest.to_owned(),
                reason: ignore_reason(pattern),
            });
            true
        })
    };
    let mut parsed = Vec::new();
    for path in &manifests {
        let relative = relative_path(path, &root);
        if ignored(&relative, &mut skipped) {
            continue;
        }
        match parse_manifest(path, &root, &config) {
            Ok(item) => parsed.extend(item),
            // An unparsable fixture is skipped like any other fixture.
            Err(_) if test_directory(&relative).is_some() => {
                kept(&workflows, &relative, false, &mut skipped);
            }
            Err(error) => {
                if let Some(report) = on_error.as_mut() {
                    report(&relative, &error.to_string());
                } else {
                    return Err(error);
                }
            }
        }
    }
    let coordinate_manifests = manifests
        .iter()
        .filter(|path| {
            let relative = relative_path(path, &root);
            ignored_by(&ignore, &relative).is_none() && test_directory(&relative).is_none()
        })
        .cloned()
        .collect::<Vec<_>>();
    let remote = crate::git_origin::origin(&root);
    let (github_owner, github_repository) =
        if remote.as_ref().is_err_and(|e| e.starts_with("Ambiguous")) {
            (None, None)
        } else {
            github_coordinates(
                remote.as_ref().ok().and_then(|v| v.as_deref()),
                &coordinate_manifests,
            )?
        };
    let mut publishers = TRUSTED_REGISTRIES
        .iter()
        .map(|registry| (*registry, detect_publisher(&root, &workflows, *registry)))
        .collect::<BTreeMap<_, _>>();
    let mut extensions = std::collections::BTreeSet::new();
    for item in parsed.clone() {
        if item.registry != Registry::Npm {
            continue;
        }
        let data: JsonValue = serde_json::from_str(&read_manifest(&root.join(&item.manifest))?)?;
        if let Some(publisher_name) =
            data.get("publisher")
                .and_then(JsonValue::as_str)
                .filter(|_| {
                    data.get("engines")
                        .and_then(|engines| engines.get("vscode"))
                        .is_some()
                })
        {
            extensions.insert(item.manifest.clone());
            for registry in [Registry::VsCodeMarketplace, Registry::OpenVsx] {
                let publisher = detect_publisher(&root, &workflows, registry);
                if publisher.workflow.is_some() {
                    publishers.insert(registry, publisher);
                    let mut extension = item.clone();
                    extension.registry = registry;
                    extension.name = format!("{publisher_name}.{}", item.name);
                    parsed.push(extension);
                }
            }
        }
    }
    crate::audit_discovery::aliases(&root, &mut parsed)?;
    crate::audit_config::apply(&mut parsed, &config, &workflows)?;
    for registry in SCOPED_REGISTRIES {
        publishers.insert(registry, detect_publisher(&root, &workflows, registry));
    }
    canonical_composer(&mut parsed);
    crate::swift_distribution::mark_shared_tags(&mut parsed);
    let mut counts = BTreeMap::new();
    for item in &parsed {
        // JS skip records carry no registry, except Packagist development copies.
        let uncounted =
            item.audit.contains_key("discovery_skip") && item.registry != Registry::Packagist;
        if test_directory(&item.manifest).is_none() && !uncounted && item.publishable {
            *counts.entry(item.registry).or_insert(0_usize) += 1;
        }
    }
    let npm = crate::package_coverage::NpmCoverage::new(&root, &workflows, &parsed);
    let mut packages = parsed
        .into_iter()
        .filter(|item| {
            if let Some(reason) = item.audit.get("discovery_skip").and_then(JsonValue::as_str) {
                skipped.push(Skipped {
                    manifest: item.manifest.clone(),
                    reason: reason.into(),
                });
                false
            } else {
                crate::audit_config::opted_in(&config, &item.manifest)
                    || kept(&workflows, &item.manifest, item.publishable, &mut skipped)
            }
        })
        .map(|item| {
            let scope = item
                .audit
                .get("publisher_scope")
                .and_then(JsonValue::as_str)
                .map(str::to_owned);
            let match_directories = (counts.get(&item.registry).copied().unwrap_or(0) > 1
                && TRUSTED_REGISTRIES.contains(&item.registry))
                || SCOPED_REGISTRIES.contains(&item.registry);
            if let Some(scope) = scope {
                let mut scoped = item.clone();
                scoped.manifest = scope;
                let scoped = crate::package_coverage::package_workflows(&workflows, &scoped);
                let publisher = detect_publisher(&root, &scoped, item.registry);
                let publishers = BTreeMap::from([(item.registry, publisher)]);
                with_publisher(&root, item, &workflows, &publishers)
            } else if match_directories || item.registry == Registry::Npm {
                let scoped = crate::package_coverage::scoped_workflows(
                    &workflows,
                    &item,
                    match_directories,
                    &npm,
                );
                let publisher = detect_publisher(&root, &scoped, item.registry);
                let publishers = BTreeMap::from([(item.registry, publisher)]);
                with_publisher(&root, item, &workflows, &publishers)
            } else {
                with_publisher(&root, item, &workflows, &publishers)
            }
        })
        .collect::<Vec<_>>();
    packages.retain(|item| {
            let Some(kind) = internal_workload(item, extensions.contains(&item.manifest)) else {
                return true;
            };
            if crate::audit_config::opted_in(&config, &item.manifest) {
                return true;
            }
            skipped.push(Skipped {
                manifest: item.manifest.clone(),
                reason: format!(
                    "internal {kind} workload: no workflow publishes it and no source decision lists it under \"publish\""
                ),
            });
            false
        });
    let dockerfiles = dockerfiles
        .iter()
        .map(|path| relative_path(path, &root))
        .filter(|item| !ignored(item, &mut skipped) && kept(&workflows, item, true, &mut skipped))
        .collect::<Vec<_>>();
    packages.extend(container_packages(
        &dockerfiles,
        &workflows,
        github_owner.as_deref(),
        github_repository.as_deref(),
    ));
    let chrome = detect_publisher(&root, &workflows, Registry::ChromeWebStore);
    if let Some(workflow) = &chrome.workflow {
        let package = Package::new(
            Registry::ChromeWebStore,
            github_repository
                .clone()
                .unwrap_or_else(|| "chrome-extension".into()),
            None,
            format!(".github/workflows/{workflow}"),
        );
        packages.push(with_publisher(
            &root,
            package,
            &workflows,
            &BTreeMap::from([(Registry::ChromeWebStore, chrome)]),
        ));
    }
    packages.sort_by(|left, right| {
        (left.registry, &left.manifest, &left.name).cmp(&(
            right.registry,
            &right.manifest,
            &right.name,
        ))
    });
    if let Err(warning) = remote {
        for item in &mut packages {
            item.warnings.push(warning.into());
        }
    }
    crate::activation::audit(&mut packages, &workflows);
    crate::nuget_preflight::audit(&root, &workflows, &mut packages);
    crate::package_coverage::audit_wrappers(&root, &mut packages)?;
    if options.include_skipped {
        skipped.sort_by(|left, right| left.manifest.cmp(&right.manifest));
    } else {
        skipped.clear();
    }
    let mut inspection = Inspection {
        schema_version: 1,
        repository: RepositoryInfo {
            root: root.to_string_lossy().into_owned(),
            github_owner,
            github_repository,
            release_workflow: TRUSTED_REGISTRIES
                .iter()
                .find_map(|registry| publishers[registry].workflow.clone()),
            pages_workflow: pages_workflow(&workflows),
        },
        packages,
        skipped,
    };
    crate::repository_identity::inspect_manifest_repositories(&mut inspection);
    crate::identity_conflicts::mark(&mut [&mut inspection]);
    Ok(inspection)
}

/// Keep a manifest outside test and example directories, or one inside them
/// that a workflow publishes; record why others are skipped.
fn kept(
    workflows: &[Workflow],
    manifest: &str,
    publishable: bool,
    skipped: &mut Vec<Skipped>,
) -> bool {
    let Some(directory) = test_directory(manifest) else {
        return true;
    };
    if !["docs", "experiments", "case-studies", "dev/log"].contains(&directory)
        && publishable
        && referenced_by_workflow(workflows, manifest)
    {
        return true;
    }
    skipped.push(Skipped {
        manifest: manifest.to_owned(),
        reason: test_directory_reason(directory),
    });
    false
}

/// Registries whose publication evidence is scoped to one manifest.
const SCOPED_REGISTRIES: [Registry; 5] = [
    Registry::MavenCentral,
    Registry::Packagist,
    Registry::GoModules,
    Registry::Cmake,
    Registry::Swiftpm,
];

/// Benchmark/fixture manifests are internal unless a workflow releases them.
fn internal_workload(item: &Package, extension: bool) -> Option<&'static str> {
    if item.workflow.is_some() {
        return None;
    }
    if extension && item.registry == Registry::Npm {
        return Some("VS Code extension");
    }
    let pattern = Regex::new(r"(?i)^(?:bench(?:mark)?(?:es|s)?|perf)$").expect("static pattern");
    let parts = item.manifest.split('/').collect::<Vec<_>>();
    parts[..parts.len().saturating_sub(1)]
        .iter()
        .any(|part| pattern.is_match(part))
        .then_some("benchmark")
}

/// Packagist reads only the repository-root composer.json, so a same-name
/// descriptor in a subdirectory is a development copy of that distribution.
/// The root keeps the copy's declared version and the copy's publishing job.
fn canonical_composer(parsed: &mut [Package]) {
    let composer = parsed
        .iter()
        .enumerate()
        .filter(|(_, item)| {
            item.registry == Registry::Packagist && !item.audit.contains_key("discovery_skip")
        })
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    let Some(root) = composer
        .iter()
        .copied()
        .find(|index| parsed[*index].manifest == "composer.json")
    else {
        return;
    };
    for copy in composer {
        if copy == root || parsed[copy].name != parsed[root].name {
            continue;
        }
        let (name, manifest, version) = (
            parsed[root].name.clone(),
            parsed[copy].manifest.clone(),
            parsed[copy].version.clone(),
        );
        let item = &mut parsed[copy];
        item.audit.insert(
            "discovery_skip".into(),
            JsonValue::String(format!(
                "Packagist reads only the repository-root composer.json; {manifest} is a development descriptor of {name}"
            )),
        );
        item.publishable = false;
        let root = &mut parsed[root];
        if root.version.is_none() && version.is_some() {
            root.version = version;
            root.audit
                .insert("version_source".into(), JsonValue::String(manifest.clone()));
        }
        root.audit
            .entry("publisher_scope".into())
            .or_insert(JsonValue::String(manifest));
    }
}

fn with_publisher(
    root: &Path,
    mut item: Package,
    workflows: &[Workflow],
    publishers: &BTreeMap<Registry, Publisher>,
) -> Package {
    let Some(publisher) = publishers.get(&item.registry).filter(|_| item.publishable) else {
        return item;
    };
    item.workflow.clone_from(&publisher.workflow);
    item.workflow_jobs.clone_from(&publisher.jobs);
    if !publisher.labels.is_empty() {
        item.audit.insert(
            "workflow_job_names".into(),
            serde_json::json!(publisher.labels),
        );
    }
    // Reusable workflows publish under the caller's identity; the callee
    // jobs are kept so setup and recovery act on the actual publishing job.
    item.workflow_callees.clone_from(&publisher.callees);
    crate::publishers::evidence::operation(root, &mut item, workflows);
    item.authentication_gate.clone_from(&publisher.gate);
    item.environment.clone_from(&publisher.environment);
    if publisher.candidates.len() > 1 {
        item.workflow_candidates.clone_from(&publisher.candidates);
    }
    item.credential_requirements =
        crate::credential_requirements::credential_requirements(item.registry, workflows);
    let mut secrets = token_secrets(workflows, item.registry);
    let mut names = std::collections::BTreeSet::new();
    secrets.retain(|s| names.insert(s.secret.clone()));
    item.warnings.extend(publisher.warnings.iter().cloned());
    if !publisher.fallbacks.is_empty() {
        item.audit.insert(
            "token_fallbacks".into(),
            serde_json::json!(publisher.fallbacks),
        );
    }
    if publisher.policy.is_some() {
        item.publishing_policy.clone_from(&publisher.policy);
    }
    // Tags and registry hooks release Go modules, Packagist packages and
    // CMake archives without a workflow, so only evidence is reported.
    if publisher.workflow.is_none()
        && publisher.candidates.is_empty()
        && release_evidence(item.registry).is_none()
        && item.registry != Registry::Swiftpm
    {
        item.warnings.push(format!(
            "no workflow publishes {} to {}; CI releases will not reach it",
            item.name, item.registry
        ));
    }
    item.warnings.extend(
        secrets
            .iter()
            .filter(|_| {
                !item.publishing_policy.as_deref().is_some_and(|policy| {
                    policy.contains("oidc") || policy == "mixed-authentication"
                })
            })
            .map(|secret| token_secret_warning(item.registry, secret)),
    );
    for secret in secrets {
        if !item.token_secrets.contains(&secret.secret) {
            item.token_secrets.push(secret.secret);
        }
    }
    item
}

fn collect_manifests(
    directory: &Path,
    manifests: &mut Vec<PathBuf>,
    dockerfiles: &mut Vec<PathBuf>,
) -> Result<()> {
    let mut entries = fs::read_dir(directory)
        .with_context(|| format!("cannot read {}", directory.display()))?
        .collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(std::fs::DirEntry::file_name);

    for entry in entries {
        let path = entry.path();
        if path.is_dir() {
            if !IGNORED_DIRECTORIES.contains(&entry.file_name().to_string_lossy().as_ref()) {
                collect_manifests(&path, manifests, dockerfiles)?;
            }
        } else if CONTAINER_FILES.contains(&entry.file_name().to_string_lossy().as_ref()) {
            dockerfiles.push(path);
        } else if is_manifest(&path) {
            manifests.push(path);
        }
    }
    Ok(())
}

fn is_manifest(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    matches!(
        name,
        "package.json"
            | "Cargo.toml"
            | "pyproject.toml"
            | "setup.py"
            | "go.mod"
            | "pom.xml"
            | "build.gradle"
            | "build.gradle.kts"
            | "Package.swift"
            | "composer.json"
            | "jsr.json"
            | "deno.json"
            | "CMakeLists.txt"
            | "conanfile.py"
            | "vcpkg.json"
    ) || matches!(
        path.extension().and_then(|extension| extension.to_str()),
        Some("csproj" | "fsproj" | "vbproj" | "nuspec" | "gemspec")
    )
}

/// Read a manifest without the byte order mark that editors on Windows may
/// save; npm and Cargo accept it.
fn read_manifest(path: &Path) -> Result<String> {
    let mut contents = fs::read_to_string(path)
        .with_context(|| format!("cannot read manifest {}", path.display()))?;
    if contents.starts_with('\u{feff}') {
        contents.drain(..'\u{feff}'.len_utf8());
    }
    Ok(contents)
}

fn parse_manifest(path: &Path, root: &Path, config: &JsonValue) -> Result<Option<Package>> {
    let relative = relative_path(path, root);
    let contents = read_manifest(path)?;
    let contents = contents.as_str();
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();

    match name {
        "jsr.json" | "deno.json" => {
            let data: JsonValue = serde_json::from_str(contents)?;
            Ok(data
                .get("name")
                .and_then(JsonValue::as_str)
                .zip(json_string(&data, "version"))
                .map(|(name, version)| {
                    Package::new(Registry::Jsr, name.into(), Some(version), relative)
                }))
        }
        _ if name.ends_with(".gemspec") => Ok(Some(Package::new(
            Registry::RubyGems,
            regex_capture(contents, r#"\.name\s*=\s*['"]([^'"]+)"#)
                .unwrap_or_else(|| "unknown-ruby-package".into()),
            regex_capture(contents, r#"\.version\s*=\s*['"]([^'"]+)"#),
            relative,
        ))),
        "package.json" => parse_npm(contents, relative),
        "Cargo.toml" => {
            let mut item = parse_cargo(root, path, contents, relative)?;
            if let Some(item) = item.as_mut().filter(|p| p.version.is_none()) {
                item.version = crate::audit_discovery::cargo_field(root, path, contents, "version")
                    .and_then(|v| v.as_str().map(str::to_owned));
            }
            Ok(item)
        }
        "CMakeLists.txt" | "conanfile.py" | "vcpkg.json" => Ok(Some(crate::audit_discovery::cpp(
            root, path, relative, contents,
        )?)),
        "pyproject.toml" => parse_pyproject(contents, relative),
        "setup.py" => Ok(Some(parse_setup_py(contents, relative))),
        "go.mod" => {
            let mut item = parse_go(contents, relative);
            if let Some(version) = version_file(path)? {
                item.version = Some(format!("v{}", version.trim_start_matches('v')));
                let directory = item.manifest.rsplit_once('/').map_or(".", |(dir, _)| dir);
                let source = if directory == "." {
                    "VERSION".to_owned()
                } else {
                    format!("{directory}/VERSION")
                };
                item.audit
                    .insert("version_source".into(), JsonValue::String(source));
            }
            Ok(Some(item))
        }
        "pom.xml" => Ok(Some(parse_maven(contents, relative))),
        "build.gradle" | "build.gradle.kts" => Ok(Some(
            crate::gradle_distribution::gradle_distribution(contents, relative, path)?,
        )),
        "Package.swift" => {
            let mapping = config["swiftpm"].as_array().and_then(|items| {
                items
                    .iter()
                    .find(|item| item["manifest"] == relative.as_str())
            });
            Ok(Some(crate::swift_distribution::swift_distribution(
                contents, relative, root, mapping,
            )))
        }
        "composer.json" => parse_composer(contents, relative),
        _ if path.extension().is_some_and(|ext| ext == "nuspec") => {
            let id = xml_tag(contents, "id").filter(|id| {
                id.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
            });
            let version = xml_tag(contents, "version")
                .filter(|v| v.starts_with(|c: char| c.is_ascii_digit()));
            Ok(id
                .zip(version)
                .map(|(name, value)| Package::new(Registry::NuGet, name, Some(value), relative)))
        }
        _ if matches!(
            path.extension().and_then(|extension| extension.to_str()),
            Some("csproj" | "fsproj" | "vbproj")
        ) =>
        {
            Ok(Some(parse_dotnet(contents, path, relative)))
        }
        _ => Ok(None),
    }
}

fn parse_npm(contents: &str, manifest: String) -> Result<Option<Package>> {
    let value: JsonValue =
        serde_json::from_str(contents).with_context(|| format!("invalid JSON in {manifest}"))?;
    let Some(name) = value.get("name").and_then(JsonValue::as_str) else {
        return Ok(None);
    };
    let mut package = Package::new(
        Registry::Npm,
        name.to_owned(),
        json_string(&value, "version"),
        manifest,
    );
    let hooks = crate::npm_package::build_hooks(&value);
    if !hooks.is_empty() {
        package
            .audit
            .insert("npm_build_hooks".into(), serde_json::json!(hooks));
    }
    let private = value
        .get("private")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    Ok(Some(if private {
        package.unpublishable("package.json marks this package as private")
    } else {
        package
    }))
}

fn parse_cargo(
    root: &Path,
    path: &Path,
    contents: &str,
    manifest: String,
) -> Result<Option<Package>> {
    let value: TomlValue =
        toml::from_str(contents).with_context(|| format!("invalid TOML in {manifest}"))?;
    let Some(package) = value.get("package") else {
        return Ok(None);
    };
    let Some(name) = package.get("name").and_then(TomlValue::as_str) else {
        return Ok(None);
    };
    let item = Package::new(
        Registry::CratesIo,
        name.to_owned(),
        package
            .get("version")
            .and_then(TomlValue::as_str)
            .map(str::to_owned),
        manifest,
    );
    Ok(Some(
        if package.get("publish").is_some_and(|value| {
            let inherited = crate::audit_discovery::cargo_field(root, path, contents, "publish");
            match inherited.as_ref().unwrap_or(value) {
                TomlValue::Boolean(enabled) => !enabled,
                TomlValue::Array(names) => !names.iter().any(|v| v.as_str() == Some("crates-io")),
                _ => true,
            }
        }) {
            item.unpublishable("Cargo.toml disables publishing")
        } else {
            item
        },
    ))
}

fn parse_pyproject(contents: &str, manifest: String) -> Result<Option<Package>> {
    let value: TomlValue =
        toml::from_str(contents).with_context(|| format!("invalid TOML in {manifest}"))?;
    let metadata = value
        .get("project")
        .or_else(|| value.get("tool")?.get("poetry"));
    let Some(metadata) = metadata else {
        return Ok(None);
    };
    let Some(name) = metadata.get("name").and_then(TomlValue::as_str) else {
        return Ok(None);
    };
    let mut item = Package::new(
        Registry::PyPi,
        name.to_owned(),
        metadata
            .get("version")
            .and_then(TomlValue::as_str)
            .map(str::to_owned),
        manifest,
    );
    item.requires_python = metadata
        .get("requires-python")
        .and_then(TomlValue::as_str)
        .map(str::to_owned);
    Ok(Some(item))
}

fn parse_setup_py(contents: &str, manifest: String) -> Package {
    Package::new(
        Registry::PyPi,
        regex_capture(contents, r#"(?m)\bname\s*=\s*['\"]([^'\"]+)"#)
            .unwrap_or_else(|| "unknown-python-package".to_owned()),
        regex_capture(contents, r#"(?m)\bversion\s*=\s*['\"]([^'\"]+)"#),
        manifest,
    )
}

fn parse_go(contents: &str, manifest: String) -> Package {
    let name = contents
        .lines()
        .find_map(|line| line.trim().strip_prefix("module "))
        .map_or("unknown-go-module", str::trim)
        .to_owned();
    Package::new(Registry::GoModules, name, None, manifest)
}

fn parse_dotnet(contents: &str, path: &Path, manifest: String) -> Package {
    let fallback = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("unknown-dotnet-package")
        .to_owned();
    let mut item = Package::new(
        Registry::NuGet,
        xml_tag(contents, "PackageId")
            .or_else(|| xml_tag(contents, "AssemblyName"))
            .unwrap_or(fallback),
        dotnet_version(contents),
        manifest,
    );
    if xml_tag(contents, "IsTestProject").is_some_and(|v| v.eq_ignore_ascii_case("true"))
        || (xml_tag(contents, "OutputType")
            .is_some_and(|v| v.eq_ignore_ascii_case("exe") || v.eq_ignore_ascii_case("winexe"))
            && xml_tag(contents, "PackageId").is_none()
            && !xml_tag(contents, "IsPackable").is_some_and(|v| v.eq_ignore_ascii_case("true")))
    {
        item.publishable = false;
        item.audit.insert(
            "discovery_skip".into(),
            "executable or test project without explicit package intent".into(),
        );
    }
    if xml_tag(contents, "IsPackable").is_some_and(|value| value.eq_ignore_ascii_case("false")) {
        item.publishable = false;
        item.audit.insert(
            "discovery_skip".into(),
            "MSBuild IsPackable is false".into(),
        );
    }
    item
}

fn dotnet_version(contents: &str) -> Option<String> {
    let literal = |tag: &str| xml_tag(contents, tag).filter(|value| !value.contains("$("));
    if let Some(explicit) = literal("PackageVersion").or_else(|| literal("Version")) {
        return Some(explicit);
    }
    // MSBuild derives Version from VersionPrefix and VersionSuffix.
    let prefix = literal("VersionPrefix")?;
    Some(match literal("VersionSuffix") {
        Some(suffix) => format!("{prefix}-{suffix}"),
        None => prefix,
    })
}

/// A plain sibling VERSION file, as release tooling for Go/C++ often keeps.
pub fn version_file(manifest: &Path) -> Result<Option<String>> {
    let path = manifest.with_file_name("VERSION");
    let contents = match fs::read_to_string(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("cannot read {}", path.display())),
    };
    let value = contents.trim_start_matches('\u{feff}').trim().to_owned();
    Ok(Regex::new(r"^v?\d+(?:\.\d+){1,3}(?:[-+][\w.-]+)?$")
        .expect("static pattern")
        .is_match(&value)
        .then_some(value))
}

fn parse_maven(contents: &str, manifest: String) -> Package {
    let artifact =
        xml_tag(contents, "artifactId").unwrap_or_else(|| "unknown-maven-artifact".to_owned());
    let group = xml_tag(contents, "groupId");
    Package::new(
        Registry::MavenCentral,
        group.map_or_else(|| artifact.clone(), |group| format!("{group}:{artifact}")),
        xml_tag(contents, "version"),
        manifest,
    )
}

fn parse_composer(contents: &str, manifest: String) -> Result<Option<Package>> {
    let value: JsonValue =
        serde_json::from_str(contents).with_context(|| format!("invalid JSON in {manifest}"))?;
    let Some(name) = value.get("name").and_then(JsonValue::as_str) else {
        return Ok(None);
    };
    Ok(Some(Package::new(
        Registry::Packagist,
        name.to_owned(),
        json_string(&value, "version"),
        manifest,
    )))
}

fn json_string(value: &JsonValue, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(JsonValue::as_str)
        .map(str::to_owned)
}

fn regex_capture(contents: &str, pattern: &str) -> Option<String> {
    Regex::new(pattern)
        .expect("static regular expression must compile")
        .captures(contents)
        .and_then(|captures| captures.get(1))
        .map(|capture| capture.as_str().to_owned())
}

fn xml_tag(contents: &str, tag: &str) -> Option<String> {
    regex_capture(
        contents,
        &format!(r"(?s)<{tag}(?:\s[^>]*)?>\s*([^<]+?)\s*</{tag}>"),
    )
}

fn relative_path(path: &Path, root: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn github_coordinates(
    remote: Option<&str>,
    manifests: &[PathBuf],
) -> Result<(Option<String>, Option<String>)> {
    if let Some(coordinates) = remote.and_then(parse_github_url) {
        return Ok(coordinates);
    }
    for manifest in manifests {
        let contents = read_manifest(manifest)?;
        let repository = match manifest.file_name().and_then(|name| name.to_str()) {
            Some("package.json") => {
                let value: JsonValue = serde_json::from_str(&contents)?;
                value
                    .get("repository")
                    .and_then(|repository| {
                        repository
                            .as_str()
                            .or_else(|| repository.get("url").and_then(JsonValue::as_str))
                    })
                    .map(str::to_owned)
            }
            Some("Cargo.toml") => {
                let value: TomlValue = toml::from_str(&contents)?;
                value
                    .get("package")
                    .and_then(|package| package.get("repository"))
                    .and_then(TomlValue::as_str)
                    .map(str::to_owned)
            }
            _ => None,
        };
        if let Some(coordinates) = repository.as_deref().and_then(parse_github_url) {
            return Ok(coordinates);
        }
    }
    Ok((None, None))
}

fn parse_github_url(remote: &str) -> Option<(Option<String>, Option<String>)> {
    let pattern = Regex::new(r"(?i)^(?:git\+)?(?:(?:https|ssh)://(?:[^/\s@]+@)?github\.com/|git@github\.com:)([a-z0-9_.-]+)/([a-z0-9_.-]+?)(?:\.git)?/?$").ok()?;
    let parts = pattern.captures(remote)?;
    Some((Some(parts[1].to_owned()), Some(parts[2].to_owned())))
}
