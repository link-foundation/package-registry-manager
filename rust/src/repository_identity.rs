//! Compare the canonical GitHub repository with metadata and registry identities.

use std::path::Path;
use std::time::Duration;

use base64::Engine as _;
use serde_json::Value;

use crate::model::{
    Inspection, Package, PublisherIdentity, Registry, RepositoryInfo, RepositoryMismatch,
    TrustedPublisherPrefill,
};

/// Normalize GitHub HTTPS, SSH, npm shorthand, and provenance source URLs.
#[must_use]
pub fn github_slug(value: &str) -> Option<String> {
    let text = value.trim();
    let text = text.strip_prefix("git+").unwrap_or(text);
    let text = text.strip_prefix("github:").unwrap_or(text);
    let text = [
        "https://github.com/",
        "git@github.com:",
        "ssh://git@github.com/",
    ]
    .iter()
    .find_map(|prefix| text.strip_prefix(prefix))
    .unwrap_or(text);
    let parts: Vec<_> = text.split(['/', '?', '#', '@']).take(2).collect();
    if parts.len() != 2 {
        return None;
    }
    let name = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
    let valid = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || b"_.-".contains(&ch))
    };
    (valid(parts[0]) && valid(name)).then(|| format!("{}/{name}", parts[0]))
}

/// The repository being set up, as owner/name.
#[must_use]
pub fn repository_slug(repository: &RepositoryInfo) -> Option<String> {
    Some(format!(
        "{}/{}",
        repository.github_owner.as_ref()?,
        repository.github_repository.as_ref()?
    ))
}

/// Extract declared repository URLs from npm, Cargo, and Python manifests.
#[must_use]
pub fn manifest_urls(contents: &str, manifest: &str) -> Vec<String> {
    let contents = contents.trim_start_matches('\u{feff}');
    if manifest.ends_with("package.json") {
        let Ok(document) = serde_json::from_str::<Value>(contents) else {
            return Vec::new();
        };
        return document["repository"]
            .as_str()
            .or_else(|| document["repository"]["url"].as_str())
            .map(str::to_owned)
            .into_iter()
            .collect();
    }
    let Ok(document) = toml::from_str::<toml::Value>(contents) else {
        return Vec::new();
    };
    let mut urls = Vec::new();
    for table in [
        document.get("package"),
        document.get("tool").and_then(|value| value.get("poetry")),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(url) = table.get("repository").and_then(toml::Value::as_str) {
            urls.push(url.to_owned());
        }
    }
    for table in [
        document.get("project"),
        document.get("tool").and_then(|value| value.get("poetry")),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(table) = table.get("urls").and_then(toml::Value::as_table) {
            for url in table.values() {
                if let Some(url) = url.as_str() {
                    urls.push(url.to_owned());
                }
            }
        }
    }
    urls
}

pub(crate) async fn npm_mismatch(
    package: &mut Package,
    repo: &RepositoryInfo,
    verbose: bool,
) -> bool {
    let remote = package.audit.remove("registry_description");
    let Some(old) = package
        .audit
        .get("registry_repository")
        .and_then(Value::as_str)
        .and_then(github_slug)
    else {
        return false;
    };
    if repository_slug(repo).is_none_or(|slug| old.eq_ignore_ascii_case(&slug)) {
        return false;
    }
    let root = Path::new(&repo.root);
    if let Some(current) = identity_command(
        "gh",
        &["api", &format!("repos/{old}"), "--jq", ".full_name"],
        root,
        verbose,
    )
    .await
    .and_then(|s| github_slug(&s))
    {
        let transferred =
            repository_slug(repo).is_some_and(|slug| current.eq_ignore_ascii_case(&slug));
        package
            .audit
            .insert("registry_canonical".into(), Value::from(current));
        if transferred {
            return false;
        }
    }
    package.trusted_publishing = None;
    if let Some(local) = std::fs::read(root.join(&package.manifest))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    {
        if let (Some(a), Some(b)) = (
            local["description"].as_str(),
            remote.as_ref().and_then(Value::as_str),
        ) {
            if !a.trim().is_empty()
                && !b.trim().is_empty()
                && !a.trim().eq_ignore_ascii_case(b.trim())
            {
                package
                    .audit
                    .insert("purpose_differs".into(), Value::Bool(true));
            }
        }
    }
    true
}

/// Compare evidence and produce warnings without confusing provenance with settings.
pub fn compare_repositories(package: &mut Package, repository: &RepositoryInfo, urls: &[String]) {
    let Some(slug) = repository_slug(repository) else {
        return;
    };
    let mut pairs: Vec<_> = urls
        .iter()
        .filter_map(|url| github_slug(url).map(|slug| ("manifest", slug)))
        .collect();
    package.audit.remove("registry_identity");
    if let Some(old) = package
        .audit
        .get("registry_repository")
        .and_then(Value::as_str)
        .and_then(github_slug)
    {
        if !old.eq_ignore_ascii_case(&slug) {
            let related = old
                .split('/')
                .zip(slug.split('/'))
                .any(|(a, b)| a.eq_ignore_ascii_case(b));
            let owner = repository.github_owner.as_deref().unwrap_or_default();
            let foreign = package.registry == Registry::Npm
                && old
                    .split_once('/')
                    .is_some_and(|(o, _)| !o.eq_ignore_ascii_case(owner))
                && package
                    .audit
                    .get("registry_owners")
                    .and_then(Value::as_array)
                    .is_some_and(|names| {
                        !names.is_empty()
                            && names
                                .iter()
                                .all(|n| n.as_str().is_some_and(|v| !v.eq_ignore_ascii_case(owner)))
                    });
            package.audit.insert(
                "registry_identity".into(),
                Value::from(
                    if package
                        .audit
                        .get("registry_canonical")
                        .and_then(Value::as_str)
                        .is_some_and(|v| v.eq_ignore_ascii_case(&slug))
                    {
                        "verified transfer or rename"
                    } else if foreign
                        && package.audit.get("purpose_differs") == Some(&Value::Bool(true))
                    {
                        "likely unrelated package name collision"
                    } else if package.registry == Registry::Npm {
                        "unknown identity, possible transfer or name collision"
                    } else if related {
                        "possible transfer or rename"
                    } else {
                        "possible foreign package collision"
                    },
                ),
            );
            pairs.push(("registry", old));
        }
    }
    pairs.extend(
        package
            .provenance_repositories
            .iter()
            .filter_map(|url| github_slug(url).map(|slug| ("provenance", slug))),
    );
    if let Some(publishers) = &package.configured_publishers {
        pairs.extend(
            publishers
                .iter()
                .map(|publisher| ("trusted publisher", publisher.repository.clone())),
        );
    }
    package.repository_mismatches.clear();
    package
        .warnings
        .retain(|warning| !warning.starts_with("repository mismatch:"));
    for (source, old) in pairs {
        if old.eq_ignore_ascii_case(&slug) {
            continue;
        }
        let finding = RepositoryMismatch {
            source: source.to_owned(),
            repository: old,
        };
        if !package.repository_mismatches.contains(&finding) {
            package.warnings.push(format!(
                "repository mismatch: {} still names {}; repository being set up is {slug}",
                finding.source, finding.repository
            ));
            if source == "registry" && package.registry == Registry::Npm {
                let identity = package
                    .audit
                    .get("registry_identity")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let scope = if package.name.starts_with('@') || identity.starts_with("verified") {
                    String::new()
                } else {
                    format!(
                        ". Consider @{}/{} after checking scope ownership and availability",
                        repository
                            .github_owner
                            .as_deref()
                            .unwrap_or_default()
                            .to_lowercase(),
                        package.name
                    )
                };
                package.warnings.push(format!(
                    "repository mismatch: {identity}. Confirm ownership{scope}"
                ));
            }
            package.repository_mismatches.push(finding);
        }
    }
}

/// Check local manifest identities even during offline inspection.
pub fn inspect_manifest_repositories(inspection: &mut Inspection) {
    for package in &mut inspection.packages {
        if !matches!(
            package.registry,
            crate::model::Registry::Npm
                | crate::model::Registry::CratesIo
                | crate::model::Registry::PyPi
        ) {
            continue;
        }
        let Ok(contents) =
            std::fs::read_to_string(Path::new(&inspection.repository.root).join(&package.manifest))
        else {
            continue;
        };
        let readme = Path::new(&inspection.repository.root)
            .join(&package.manifest)
            .with_file_name("README.md");
        if package.name.rsplit('/').next().is_some_and(|name| {
            matches!(name, "example-package-name" | "my-package" | "my_package")
        }) || contents.contains("-ai-driven-development-pipeline-template")
            || std::fs::read_to_string(readme).is_ok_and(|text| {
                text.lines().any(|line| {
                    line.trim() == "# my-package"
                        || (line.starts_with("# ")
                            && line
                                .trim()
                                .ends_with("-ai-driven-development-pipeline-template"))
                })
            })
        {
            package
                .audit
                .insert("template_manifest".into(), Value::Bool(true));
        }
        let urls = manifest_urls(&contents, &package.manifest);
        compare_repositories(package, &inspection.repository, &urls);
        if package
            .repository_mismatches
            .iter()
            .any(|finding| finding.source == "manifest")
        {
            package.manifest_urls = urls;
        }
    }
}

/// Run a bounded read-only lookup without relaying authentication output.
pub async fn identity_command(
    program: &str,
    args: &[&str],
    directory: &Path,
    verbose: bool,
) -> Option<String> {
    let mut command = tokio::process::Command::new(program);
    let preload = if program == "npm" && args.starts_with(&["trust", "list"]) {
        crate::auth_urls::write_npm_shim(false).ok()
    } else {
        None
    };
    if let Some((_, path)) = &preload {
        command.env(
            "NODE_OPTIONS",
            crate::auth_urls::node_options_with_shim(
                std::env::var("NODE_OPTIONS").ok().as_deref(),
                &path.to_string_lossy(),
            ),
        );
    }
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        command
            .args(args)
            .current_dir(directory)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await;
    if let Ok(Ok(output)) = result {
        if output.status.success() {
            return Some(String::from_utf8_lossy(&output.stdout).trim().to_owned());
        }
    }
    if verbose {
        eprintln!("{program} repository identity lookup unavailable");
    }
    None
}

/// Follow repository transfers through GitHub's canonical `full_name`.
pub async fn resolve_repository(inspection: &mut Inspection, verbose: bool) {
    let Some(slug) = repository_slug(&inspection.repository) else {
        return;
    };
    let endpoint = format!("repos/{slug}");
    if let Some(canonical) = identity_command(
        "gh",
        &["api", &endpoint, "--jq", ".full_name"],
        Path::new(&inspection.repository.root),
        verbose,
    )
    .await
    .and_then(|output| github_slug(&output))
    {
        if let Some((owner, name)) = canonical.split_once('/') {
            inspection.repository.github_owner = Some(owner.to_owned());
            inspection.repository.github_repository = Some(name.to_owned());
        }
    }
}

/// Normalize npm, crates.io, and `PyPI` publisher JSON to public settings.
#[must_use]
pub fn publisher_identities(document: &Value) -> Vec<PublisherIdentity> {
    if let Some(items) = document.as_array() {
        return items.iter().flat_map(publisher_identities).collect();
    }
    if document["type"]
        .as_str()
        .is_some_and(|kind| kind != "github")
    {
        return Vec::new();
    }
    for key in ["github_configs", "publishers", "trustedPublishers"] {
        if document[key].is_array() {
            return publisher_identities(&document[key]);
        }
    }
    let owned = document["repository_owner"]
        .as_str()
        .zip(document["repository_name"].as_str())
        .map(|(owner, name)| format!("{owner}/{name}"));
    let repository = document["claims"]["repository"]
        .as_str()
        .or_else(|| document["repository"].as_str())
        .or(owned.as_deref())
        .and_then(github_slug);
    let Some(repository) = repository else {
        return Vec::new();
    };
    let validation = ["status", "validated", "expired", "validatedAt", "expiresAt"]
        .into_iter()
        .filter_map(|key| {
            let value = document
                .get(key)
                .or_else(|| document.get(key.replace("At", "_at")))?;
            (value.is_boolean()
                || value.as_str().is_some_and(|s| {
                    s.len() <= 64
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b" .:+_-".contains(&b))
                }))
            .then(|| (key.to_owned(), value.clone()))
        })
        .collect();
    vec![PublisherIdentity {
        validation,
        permissions: document["permissions"].as_array().map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        }),
        id: document["id"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| document["id"].as_u64().map(|id| id.to_string())),
        repository,
        workflow: document["claims"]["workflow_ref"]["file"]
            .as_str()
            .or_else(|| document["workflow_filename"].as_str())
            .or_else(|| document["workflow"].as_str())
            .or_else(|| document["file"].as_str())
            .map(str::to_owned),
        environment: document["claims"]["environment"]
            .as_str()
            .or_else(|| document["environment"].as_str())
            .map(str::to_owned),
    }]
}

/// Report only explicit provider evidence. A grant is independent of validation.
#[must_use]
pub fn npm_validation(entry: &PublisherIdentity) -> &'static str {
    let field = |key: &str| entry.validation.get(key);
    let flag =
        |key: &str| field(key).and_then(|v| v.as_bool().or_else(|| v.as_str()?.parse().ok()));
    let past = |key: &str| {
        field(key)
            .and_then(Value::as_str)
            .and_then(|s| crate::timestamps::parse(s).ok())
            .is_some_and(|t| t <= time::OffsetDateTime::now_utc())
    };
    let status = field("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    if status == "expired" || flag("expired") == Some(true) || past("expiresAt") {
        "expired"
    } else if status == "pending" || flag("validated") == Some(false) {
        "pending"
    } else if matches!(status.as_str(), "active" | "validated")
        || flag("validated") == Some(true)
        || past("validatedAt")
    {
        "validated"
    } else {
        "unknown"
    }
}

/// Parse npm's interactive human-readable list, including multiple publishers.
#[must_use]
pub fn npm_publishers(output: &str) -> Vec<PublisherIdentity> {
    if let Ok(document) = serde_json::from_str(output) {
        return publisher_identities(&document);
    }
    let ansi = regex::Regex::new(r"\x1b\[[0-9;]*m").expect("constant ANSI pattern");
    let output = ansi.replace_all(output, "");
    let mut result = Vec::new();
    let mut fields = serde_json::Map::new();
    for line in output.lines() {
        let Some((key, value)) = line.trim().split_once(':') else {
            continue;
        };
        if key == "type" && !fields.is_empty() {
            result.extend(publisher_identities(&Value::Object(std::mem::take(
                &mut fields,
            ))));
        }
        if key == "permissions" {
            let grants = value
                .split(',')
                .map(|grant| {
                    Value::from(match grant.trim() {
                        "publish" => "createPackage",
                        "stage publish" => "createStagedPackage",
                        name => name,
                    })
                })
                .collect();
            fields.insert(key.into(), Value::Array(grants));
        } else if [
            "id",
            "type",
            "repository",
            "file",
            "environment",
            "status",
            "Status",
            "validated",
            "expired",
            "validatedAt",
            "expiresAt",
        ]
        .contains(&key)
        {
            fields.insert(
                if key == "Status" { "status" } else { key }.to_owned(),
                Value::String(value.trim().to_owned()),
            );
        }
    }
    result.extend(publisher_identities(&Value::Object(fields)));
    result
}

/// Require repository, workflow, and environment equality for verification.
#[must_use]
pub fn publisher_matches(
    publisher: &PublisherIdentity,
    expected: &TrustedPublisherPrefill,
) -> bool {
    publisher.repository.eq_ignore_ascii_case(&format!(
        "{}/{}",
        expected.organization, expected.repository
    )) && publisher.workflow.as_deref() == Some(&expected.workflow)
        && publisher.environment == expected.environment
}

/// Operations requested from npm for the selected workflow.
pub(crate) fn required_grants(package: &Package) -> &'static [&'static str] {
    match package
        .audit
        .get("publish_operation")
        .and_then(Value::as_str)
    {
        Some("stage") => &["createStagedPackage"],
        Some("direct-and-stage") => &["createPackage", "createStagedPackage"],
        _ => &["createPackage"],
    }
}

fn unexpected_grants(grants: &[String], package: &Package) -> bool {
    grants
        .iter()
        .any(|s| !matches!(s.as_str(), "createPackage" | "createStagedPackage"))
        || (required_grants(package) == ["createStagedPackage"]
            && grants.iter().any(|s| s == "createPackage"))
}

pub(crate) fn grant_warning(entry: &PublisherIdentity, package: &Package) -> Option<&'static str> {
    if package.registry != Registry::Npm {
        return None;
    }
    let grants = entry.permissions.as_ref()?;
    if unexpected_grants(grants, package) {
        return Some("Unexpected npm permissions. Review the stored publisher before continuing.");
    }
    (required_grants(package) == ["createPackage"]
        && grants.iter().any(|s| s == "createStagedPackage")
        && grants.iter().any(|s| s == "createPackage"))
        .then_some("npm also granted stage publish alongside direct publish. Only direct publish was requested. Review this registry-added capability.")
}

pub(crate) fn grants_match(entry: &PublisherIdentity, package: &Package) -> Option<bool> {
    if package.registry != Registry::Npm {
        return Some(true);
    }
    let grants = entry.permissions.as_ref()?;
    Some(
        !unexpected_grants(grants, package)
            && required_grants(package)
                .iter()
                .all(|required| grants.iter().any(|s| s == *required)),
    )
}

/// Compare current settings independently of the latest release's provenance.
pub fn verify_publisher_settings(package: &mut Package, repository: &RepositoryInfo) {
    const WARNING: &str = "configured trusted publisher could not be verified; setup must check the repository, workflow and environment in registry settings";
    if !matches!(
        package.registry,
        Registry::Npm | Registry::CratesIo | Registry::PyPi
    ) {
        return;
    }
    let expected = TrustedPublisherPrefill {
        provider: "github-actions".into(),
        organization: repository.github_owner.clone().unwrap_or_default(),
        repository: repository.github_repository.clone().unwrap_or_default(),
        workflow: package.workflow.clone().unwrap_or_default(),
        environment: package.environment.clone(),
        project: None,
    };
    package.warnings.retain(|warning| warning != WARNING);
    package.publisher_settings_verified = None;
    let Some(entries) = &package.configured_publishers else {
        return;
    };
    let mut unknown = false;
    let verified = entries.iter().any(|entry| {
        if expected.workflow.is_empty() || !publisher_matches(entry, &expected) {
            return false;
        }
        let result = grants_match(entry, package);
        unknown |= result.is_none();
        result == Some(true)
    });
    if let Some(warning) = entries
        .iter()
        .filter(|e| publisher_matches(e, &expected))
        .find_map(|e| grant_warning(e, package))
    {
        package.warnings.push(warning.to_string());
    }
    if package.registry == Registry::Npm {
        let mut matched = entries
            .iter()
            .filter(|e| publisher_matches(e, &expected) && grants_match(e, package) == Some(true));
        let validation = match (matched.next(), matched.next()) {
            (Some(entry), None) => npm_validation(entry),
            _ => "unknown",
        };
        package
            .audit
            .insert("publisher_validation".into(), Value::from(validation));
    }
    if !verified && unknown {
        package.publisher_settings_reason =
            Some("npm grant unknown; check npm trust list --json permissions".into());
        return;
    }
    package.publisher_settings_verified = Some(verified);
    if !verified {
        package.warnings.push(WARNING.into());
    }
}

/// Extract npm SLSA and `PyPI` publisher repository identities from provenance.
#[must_use]
pub fn provenance_repositories(document: &Value) -> Vec<String> {
    let mut urls = Vec::new();
    if let Some(bundles) = document["attestation_bundles"].as_array() {
        for bundle in bundles {
            if bundle["publisher"]["kind"] == "GitHub" {
                if let Some(url) = bundle["publisher"]["repository"].as_str() {
                    urls.push(url.to_owned());
                }
            }
        }
    }
    if let Some(attestations) = document["attestations"].as_array() {
        for item in attestations {
            let Some(payload) = item["bundle"]["dsseEnvelope"]["payload"]
                .as_str()
                .filter(|payload| payload.len() <= 2 * 1024 * 1024)
            else {
                continue;
            };
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(payload) else {
                continue;
            };
            let Ok(statement) = serde_json::from_slice::<Value>(&bytes) else {
                continue;
            };
            for url in [
                statement["predicate"]["invocation"]["configSource"]["uri"].as_str(),
                statement["predicate"]["buildDefinition"]["externalParameters"]["workflow"]
                    ["repository"]
                    .as_str(),
            ]
            .into_iter()
            .flatten()
            {
                urls.push(url.to_owned());
            }
        }
    }
    let mut repositories: Vec<_> = urls.iter().filter_map(|url| github_slug(url)).collect();
    repositories.sort();
    repositories.dedup();
    repositories
}

#[cfg(test)]
mod grant_tests {
    use super::*;

    #[test]
    fn direct_and_staged_permissions_are_independent() {
        let mut package =
            Package::new(Registry::Npm, "example".into(), None, "package.json".into());
        for (text, direct, stage) in [
            ("", None, None),
            ("permissions: publish", Some(true), Some(false)),
            ("permissions: stage publish", Some(false), Some(true)),
            (
                "permissions: publish, stage publish",
                Some(true),
                Some(false),
            ),
        ] {
            let entries = npm_publishers(&format!(
                "type: github\nrepository: org/name\nfile: js.yml\n{text}"
            ));
            let entry = &entries[0];
            package.audit.remove("publish_operation");
            assert_eq!(grants_match(entry, &package), direct);
            package
                .audit
                .insert("publish_operation".into(), "stage".into());
            assert_eq!(grants_match(entry, &package), stage);
            let json = serde_json::to_string(entry).unwrap();
            assert_eq!(npm_publishers(&json)[0].permissions, entry.permissions);
        }
    }
}

#[cfg(test)]
mod validation_tests {
    use super::{npm_publishers, npm_validation};
    #[test]
    fn matching_grants_do_not_imply_validation() {
        let identity="type: github\nid: one\nrepository: org/project\nfile: js.yml\npermissions: publish, stage publish";
        assert_eq!(npm_validation(&npm_publishers(identity)[0]), "unknown");
        assert_eq!(
            npm_validation(&npm_publishers(&format!("{identity}\nStatus: Expired"))[0]),
            "expired"
        );
        assert_eq!(
            npm_validation(
                &npm_publishers(
                    r#"[{"repository":"org/project","validated":false,"expiresAt":"2020-01-01T00:00:00Z"}]"#
                )[0]
            ),
            "expired"
        );
    }
}
