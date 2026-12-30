//! Organization/user discovery from bounded snapshots of GitHub repositories.
use crate::{
    account_scan_files::AccountFiles,
    github::{failure_patterns, GithubGateway},
    registry_state::RegistryClient,
    scan_checkpoint, InspectOptions, Inspection, Registry,
};
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fmt::Write as _;
use std::path::Path;

/// Manifest, workflow, and configuration globs supplied to gh-manager.
#[must_use]
pub fn scan_matches() -> Vec<String> {
    let mut patterns: Vec<_> = [
        "CMakeLists.txt",
        "conanfile.py",
        "conanfile.txt",
        "conan.lock",
        "vcpkg.json",
        "package.json",
        "Cargo.toml",
        "pyproject.toml",
        "setup.py",
        "go.mod",
        "pom.xml",
        "build.gradle",
        "build.gradle.kts",
        "Package.swift",
        "composer.json",
        "jsr.json",
        "deno.json",
        "*.csproj",
        "*.fsproj",
        "*.vbproj",
        "*.nuspec",
        "*.gemspec",
        "Dockerfile*",
        "Containerfile*",
        "docker-compose*.yml",
        "docker-compose*.yaml",
        "compose*.yml",
        "compose*.yaml",
    ]
    .iter()
    .map(|name| format!("**/{name}"))
    .collect();
    patterns.extend(
        [
            ".github/workflows/*.yml",
            ".github/workflows/*.yaml",
            ".github/actions/**/action.yml",
            ".github/actions/**/action.yaml",
            ".package-registry-manager.json",
            ".package-registry-manager-scans.json",
        ]
        .map(str::to_owned),
    );
    patterns
}

/// Materialize API file contents for the existing parser, rejecting unsafe paths.
pub fn snapshot(root: &Path, slug: &str, files: &Value) -> Result<()> {
    for file in files
        .as_array()
        .ok_or_else(|| anyhow!("gh-manager returned an invalid file list"))?
    {
        let name = file["path"]
            .as_str()
            .ok_or_else(|| anyhow!("file path missing"))?;
        if name.contains(['\\', ':'])
            || name
                .split('/')
                .any(|part| matches!(part, "" | "." | ".." | ".git"))
        {
            bail!("unsafe repository file path");
        }
        let contents = file["content"]
            .as_str()
            .ok_or_else(|| anyhow!("gh-manager returned no file content"))?;
        let target = root.join(name);
        std::fs::create_dir_all(target.parent().expect("file parent"))?;
        std::fs::write(target, contents)?;
    }
    std::fs::create_dir_all(root.join(".git"))?;
    std::fs::write(
        root.join(".git/config"),
        format!("[remote \"origin\"]\n  url = https://github.com/{slug}.git\n"),
    )?;
    Ok(())
}

/// Package findings keep unknown registry answers distinct from unpublished packages.
#[must_use]
pub fn findings(inspection: &Inspection) -> Vec<Value> {
    let slug =
        crate::repository_identity::repository_slug(&inspection.repository).unwrap_or_default();
    let mut results = Vec::new();
    for package in inspection
        .packages
        .iter()
        .filter(|package| package.publishable)
    {
        let common = json!({"repository":slug,"registry":package.registry,"package":package.name,"manifest":package.manifest});
        let mut push = |kind: &str, evidence: Value| {
            let mut finding = common.clone();
            finding["type"] = json!(kind);
            if !evidence.is_null() {
                finding["evidence"] = evidence;
            }
            results.push(finding);
        };
        // An absent exact version is reported even when older versions exist.
        let version_state = package
            .audit
            .get("version_state")
            .and_then(Value::as_str)
            .or_else(|| {
                (package.audit.get("manifest_version_exists") == Some(&json!(false)))
                    .then_some("manifest-version-absent")
            });
        if let Some(kind) = version_state.filter(|_| package.exists_on_registry != Some(false)) {
            push(
                kind,
                json!({"expected_version":package.version,"latest_version":package.audit.get("latest_version"),"url":package.audit.get("version_evidence_url").or_else(||package.audit.get("registry_evidence_url"))}),
            );
        }
        if package.exists_on_registry.is_none()
            && (package.audit.contains_key("registry_state_reason")
                || package.registry_http_status.is_some())
        {
            push(
                "registry-state-unknown",
                json!({"reason":package.audit.get("registry_state_reason"),"http_status":package.registry_http_status}),
            );
        }
        if package.exists_on_registry == Some(false) {
            push("unpublished", Value::Null);
        }
        if package.exists_on_registry == Some(true)
            && package.trusted_publishing == Some(false)
            && matches!(
                package.registry,
                Registry::Npm | Registry::CratesIo | Registry::PyPi | Registry::NuGet
            )
        {
            push("published-without-trusted-publishing", Value::Null);
        }
        let others: Vec<_> = package
            .configured_publishers
            .iter()
            .flatten()
            .filter(|publisher| !publisher.repository.eq_ignore_ascii_case(&slug))
            .collect();
        if !others.is_empty() {
            push("trusted-publisher-other-repository", json!(others));
        }
    }
    results
}

/// One discovered repository or a recoverable scan error.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScannedRepository {
    /// Canonical GitHub owner/name.
    pub repository: String,
    /// Default branch from gh-manager discovery.
    pub default_branch: Option<String>,
    /// Workflow, cache, scanner and identity evidence.
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub integrations: Value,
    /// Parsed packages and registry evidence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspection: Option<Inspection>,
    /// Recoverable package, repository, and release-check failures.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<Value>,
    /// Failure to read or parse this repository.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Commit every file read used, when it was resolved from the branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// Whether all requested repository evidence could be read. Older reports
    /// may omit this field.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<ScanStatus>,
    /// Version sidecars requested next to the manifests, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_sidecars: Option<crate::scan_sidecars::SidecarFetch>,
}

/// Completeness of an individual repository inspection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanStatus {
    /// All requested reads and parsing were successful.
    Complete,
    /// Some repository evidence could not be collected.
    Incomplete,
}

/// Organization/user scan with package and release evidence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanReport {
    /// JSON contract version.
    pub schema_version: u32,
    /// Public GitHub organization or user login.
    #[serde(rename = "account")]
    pub github_owner: String,
    /// Discovered repositories, including scan errors.
    pub repositories: Vec<ScannedRepository>,
    /// Findings with registry identity or CI evidence.
    pub findings: Vec<Value>,
    /// Archived repository names excluded from normal inspection.
    #[serde(default)]
    pub skipped_archived: Vec<String>,
}

/// Retains temporary manifests until planning/setup ends; drops them on every exit.
pub struct RepositoryScan {
    /// Structured scan result.
    pub report: ScanReport,
    /// Owns the snapshot directories for the duration of setup.
    pub workspace: tempfile::TempDir,
}

/// Scan through the supplied GitHub gateway, then query registries independently.
#[allow(clippy::future_not_send)] // Injectable GitHub gateways need not implement Send.
pub async fn scan_repositories(
    github: &impl GithubGateway,
    org: Option<&str>,
    user: Option<&str>,
    offline: bool,
    client: &RegistryClient,
    verbose: bool,
) -> Result<RepositoryScan> {
    scan_repositories_with_progress(github, org, user, offline, client, verbose, |_, _, _, _| {
        Ok(())
    })
    .await
}

/// Scan and report each completed repository before starting the next one.
#[allow(clippy::future_not_send, clippy::too_many_arguments)]
pub async fn scan_repositories_with_progress(
    github: &impl GithubGateway,
    org: Option<&str>,
    user: Option<&str>,
    offline: bool,
    client: &RegistryClient,
    verbose: bool,
    progress: impl FnMut(&ScannedRepository, &[Value], usize, usize) -> Result<()>,
) -> Result<RepositoryScan> {
    scan_repositories_with_inactive(github, org, user, offline, client, verbose, false, progress)
        .await
}

/// Include archived and forked repositories when maintaining shared credentials.
/// Normal inspection keeps the existing active-repository scope.
#[allow(clippy::future_not_send, clippy::too_many_arguments)]
pub async fn scan_repositories_with_inactive(
    github: &impl GithubGateway,
    org: Option<&str>,
    user: Option<&str>,
    offline: bool,
    client: &RegistryClient,
    verbose: bool,
    include_inactive: bool,
    progress: impl FnMut(&ScannedRepository, &[Value], usize, usize) -> Result<()>,
) -> Result<RepositoryScan> {
    scan_repositories_with_checkpoints(
        github,
        org,
        user,
        offline,
        client,
        verbose,
        include_inactive,
        None,
        false,
        progress,
    )
    .await
}

/// Inspect an account with optional per-repository checkpoints and stderr progress.
#[allow(clippy::future_not_send, clippy::too_many_arguments)]
#[allow(clippy::fn_params_excessive_bools)] // Independent inspection options.
pub async fn scan_repositories_with_checkpoints(
    github: &impl GithubGateway,
    org: Option<&str>,
    user: Option<&str>,
    offline: bool,
    client: &RegistryClient,
    verbose: bool,
    include_inactive: bool,
    checkpoint: Option<&Path>,
    announce: bool,
    progress: impl FnMut(&ScannedRepository, &[Value], usize, usize) -> Result<()>,
) -> Result<RepositoryScan> {
    scan_scoped(
        github,
        org,
        user,
        offline,
        client,
        verbose,
        include_inactive,
        checkpoint,
        announce,
        (&[], None),
        progress,
    )
    .await
}

/// Restrict account discovery before issuing registry requests.
#[allow(
    clippy::future_not_send,
    clippy::too_many_arguments,
    clippy::fn_params_excessive_bools
)]
pub async fn scan_scoped(
    github: &impl GithubGateway,
    org: Option<&str>,
    user: Option<&str>,
    offline: bool,
    client: &RegistryClient,
    verbose: bool,
    include_inactive: bool,
    checkpoint: Option<&Path>,
    announce: bool,
    selection: (&[Registry], Option<&str>),
    mut progress: impl FnMut(&ScannedRepository, &[Value], usize, usize) -> Result<()>,
) -> Result<RepositoryScan> {
    let scoped = checkpoint.map(|path| {
        if selection.0.is_empty() && selection.1.is_none() {
            path.to_owned()
        } else {
            path.join(crate::registry_state::encode_uri_component(
                &json!(selection).to_string(),
            ))
        }
    });
    let checkpoint = scoped.as_deref();
    if org.is_some() == user.is_some() {
        bail!("choose exactly one --org or --user");
    }
    let owner = org.or(user).expect("one GitHub owner");
    if !regex::Regex::new(r"^[\w.-]+$")
        .expect("static pattern")
        .is_match(owner)
    {
        bail!("invalid account name");
    }
    let workspace = tempfile::tempdir()?;
    let tenant = crate::provider_driver::tenant(offline).await;
    let scope = if org.is_some() { "--org" } else { "--user" };
    let args = [
        "repo",
        "list",
        scope,
        owner,
        "--include-archived",
        "--include-forks",
    ]
    .map(str::to_owned);
    let repos = github.call(&args, None, workspace.path()).await?;
    let repos = repos
        .as_array()
        .ok_or_else(|| anyhow!("gh-manager returned an invalid repository list"))?;
    let mut skipped_archived: Vec<_> = repos
        .iter()
        .filter(|repo| !include_inactive && repo["archived"] == true)
        .filter_map(|repo| repo["full_name"].as_str().map(str::to_owned))
        .collect();
    skipped_archived.sort_unstable();
    let repos: Vec<_> = repos
        .iter()
        .filter(|repo| include_inactive || (repo["archived"] != true && repo["fork"] != true))
        .collect();
    let mut report = ScanReport {
        schema_version: 1,
        github_owner: owner.into(),
        repositories: Vec::new(),
        findings: Vec::new(),
        skipped_archived,
    };
    let slug_pattern = regex::Regex::new(r"^[\w.-]+/[\w.-]+$").expect("static pattern");
    for (index, repo) in repos.iter().enumerate() {
        let slug = repo["full_name"].as_str().unwrap_or("<invalid repository>");
        let branch = repo["default_branch"].as_str();
        let index_display = index + 1;
        let label = format!("[{index_display}/{}] {slug}", repos.len());
        if announce {
            eprintln!("{label} started");
        }
        let mut errors = Vec::new();
        let valid_slug = slug_pattern.is_match(slug);
        let commit = if let Some(branch) = branch.filter(|_| valid_slug) {
            github.head_commit(slug, branch, workspace.path()).await
        } else {
            None
        };
        let checkpoint = checkpoint.filter(|_| valid_slug).map(|directory| {
            scan_checkpoint::checkpoint_path(directory, &scope[2..], owner, offline, verbose, slug)
        });
        if let Some((target, commit)) = checkpoint.as_deref().zip(commit.as_deref()) {
            if let Some(saved) = scan_checkpoint::read(target, slug, commit)? {
                if announce {
                    eprintln!("{label} resumed from checkpoint");
                }
                progress(&saved.item, &saved.findings, index_display, repos.len())?;
                report.findings.extend(saved.findings);
                report.repositories.push(saved.item);
                continue;
            }
        }
        let mut version_sidecars = None;
        let finding_start = report.findings.len();
        let result: Result<Inspection> = async {
            if !valid_slug {
                bail!("invalid repository name");
            }
            // One immutable commit for every read, so sidecars match manifests.
            let reference = commit.as_deref().or(branch);
            let root = workspace.path().join(index.to_string());
            let mut reader = AccountFiles::new(github, slug, reference, workspace.path())?;
            let first = reader.read(scan_matches(), !verbose).await?;
            let mut files = first.files;
            errors.extend(first.errors);
            let lines: Vec<String> = files
                .iter()
                .flat_map(|file| {
                    file["content"]
                        .as_str()
                        .unwrap_or_default()
                        .lines()
                        .map(str::to_owned)
                })
                .collect();
            let scripts: Vec<String> = crate::publishers::script_references(&lines)
                .into_iter()
                .map(|reference| {
                    reference
                        .trim_start_matches("../")
                        .trim_start_matches("./")
                        .to_owned()
                })
                .filter(|reference| !reference.split('/').any(|part| part == ".."))
                .collect();
            if !scripts.is_empty() {
                let patterns = scripts
                    .into_iter()
                    .map(|script| format!("**/{script}"))
                    .collect();
                match reader.read(patterns, false).await {
                    Ok(result) => {
                        files.extend(result.files);
                        errors.extend(result.errors);
                    }
                    Err(error) => {
                        errors.push(json!({"stage":"discovery","message":error.to_string()}));
                    }
                }
            }
            let fetched = crate::scan_sidecars::fetch_sidecars_with(
                &mut files,
                |patterns| reader.read(patterns, false),
                |error| errors.push(error),
            )
            .await;
            if !fetched.requested.is_empty() {
                version_sidecars = Some(fetched);
            }
            if let Err(error) = reader.finish().await {
                errors.push(json!({"stage":"discovery","message":error.to_string()}));
            }
            snapshot(&root, slug, &Value::Array(files))?;
            let mut discovered = crate::discovery::inspect_repository_recovering(
                &root,
                InspectOptions {
                    include_skipped: verbose,
                },
                Some(&mut |manifest, message| {
                    errors.push(json!({"stage":"manifest","manifest":manifest,"message":message}));
                }),
            )?;
            discovered.packages.retain(|p| {
                (selection.0.is_empty() || selection.0.contains(&p.registry))
                    && selection.1.is_none_or(|n| p.name == n)
            });
            Ok(if offline || discovered.packages.is_empty() {
                discovered
            } else {
                client.probe_known_repository(&discovered).await
            })
        }
        .await;
        let mut inspection = match result {
            Ok(inspection) => {
                report.findings.extend(findings(&inspection));
                if !offline {
                    for package in &inspection.packages {
                        if package.publishable
                            && package.exists_on_registry.is_none()
                            && client.endpoints().state_url(package).is_some()
                        {
                            let mut error = json!({"stage":"registry","manifest":package.manifest,"package":package.name,"message":"registry lookup failed; package state unknown"});
                            if let Some(status) = package.registry_http_status {
                                error["http_status"] = json!(status);
                            }
                            errors.push(error);
                        }
                    }
                    release_health(
                        github,
                        slug,
                        branch,
                        &inspection,
                        workspace.path(),
                        &mut report.findings,
                        &mut errors,
                    )
                    .await;
                }
                Some(inspection)
            }
            Err(error) => {
                errors.push(json!({"stage":"repository","message":error.to_string()}));
                None
            }
        };
        let error = (!errors.is_empty()).then(|| {
            errors
                .iter()
                .map(|error| {
                    let message = error["message"].as_str().unwrap_or("scan failed");
                    error["manifest"].as_str().map_or_else(
                        || message.to_owned(),
                        |manifest| format!("{manifest}: {message}"),
                    )
                })
                .collect::<Vec<_>>()
                .join("; ")
        });
        let integrations = if let Some(row) = &mut inspection {
            crate::provider_driver::discover(row, &tenant)
                .await
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let item = ScannedRepository {
            integrations,
            repository: slug.into(),
            default_branch: branch.map(str::to_owned),
            inspection,
            status: Some(if errors.is_empty() {
                ScanStatus::Complete
            } else {
                ScanStatus::Incomplete
            }),
            error,
            errors,
            commit,
            version_sidecars,
        };
        let findings = &report.findings[finding_start..];
        if let Some(target) = checkpoint.as_deref() {
            scan_checkpoint::write(target, &item, findings)?;
        }
        if announce {
            if let Some(error) = &item.error {
                eprintln!("{label} incomplete: {error}");
            } else {
                eprintln!("{label} complete");
            }
        }
        progress(&item, findings, index_display, repos.len())?;
        report.repositories.push(item);
    }
    let mut inspections = report
        .repositories
        .iter_mut()
        .filter_map(|item| item.inspection.as_mut())
        .collect::<Vec<_>>();
    for conflict in crate::identity_conflicts::mark(&mut inspections) {
        report.findings.push(json!({"type":"package-identity-conflict","repository":conflict["sources"].as_array().unwrap_or(&Vec::new()).iter().filter_map(|s|s["repository"].as_str()).collect::<Vec<_>>().join(", "),"registry":conflict["identity"].as_str().unwrap_or_default().split(':').next(),"package":conflict["identity"].as_str().unwrap_or_default().split_once(':').map(|(_,name)|name),"evidence":conflict}));
    }
    Ok(RepositoryScan { report, workspace })
}

#[allow(clippy::too_many_arguments, clippy::future_not_send)]
async fn release_health(
    github: &impl GithubGateway,
    slug: &str,
    branch: Option<&str>,
    inspection: &Inspection,
    root: &Path,
    findings: &mut Vec<Value>,
    errors: &mut Vec<Value>,
) {
    let workflows: std::collections::BTreeSet<_> = inspection
        .repository
        .release_workflow
        .iter()
        .chain(
            inspection
                .packages
                .iter()
                .flat_map(|package| package.workflow.iter().chain(&package.workflow_candidates)),
        )
        .collect();
    let expired = regex::Regex::new(r"GitHub log download (404|410)").expect("static pattern");
    for workflow in workflows {
        let result: Result<()> = async {
            let branch = branch.ok_or_else(|| anyhow!("repository has no default branch for release inspection"))?;
            let runs = github.release_runs(slug, workflow, branch, root).await?;
            let mut eligible: Vec<_> = runs.as_array().ok_or_else(|| anyhow!("invalid release runs list"))?.iter()
                .filter(|run| run["head_branch"] == branch && matches!(run["event"].as_str(), Some("push" | "workflow_dispatch")))
                .collect();
            eligible.sort_by(|left, right| right["created_at"].as_str().cmp(&left["created_at"].as_str()).then_with(|| right["id"].as_u64().cmp(&left["id"].as_u64())));
            let Some(run) = eligible.first().filter(|run| run["conclusion"] == "failure") else { return Ok(()); };
            let mut evidence = json!({"repository":slug,"workflow":workflow,"runId":run["id"],"runUrl":run["html_url"],"conclusion":run["conclusion"]});
            findings.push(json!({"repository":slug,"type":"release-failing","evidence":evidence}));
            let mut args = vec!["runs".into(), "logs".into(), run["id"].to_string(), "--repo".into(), slug.into()];
            for pattern in failure_patterns(None) { args.extend(["--grep".into(), pattern]); }
            evidence["matches"] = match github.call(&args, None, root).await {
                Ok(matches) => matches,
                Err(error) if expired.is_match(&error.to_string()) => json!({"status":"logs-expired","matches":[]}),
                Err(error) => return Err(error),
            };
            findings.last_mut().expect("release finding")["evidence"] = evidence;
            Ok(())
        }.await;
        if let Err(error) = result {
            errors.push(json!({"stage":"release","workflow":workflow,"message":error.to_string()}));
        }
    }
}

impl ScanReport {
    /// Remove temporary local paths before printing machine-readable inspection.
    pub fn public_paths(&mut self) {
        for repo in &mut self.repositories {
            if let Some(inspection) = &mut repo.inspection {
                inspection.repository.root = format!("https://github.com/{}", repo.repository);
            }
        }
    }
    /// Human-readable table of findings and errors.
    #[must_use]
    pub fn render(&self) -> String {
        let mut output = "Repository\tRegistry\tPackage\tFinding\n".to_owned();
        for slug in &self.skipped_archived {
            let _ = writeln!(output, "{slug}\t-\t-\tskipped archived");
        }
        for finding in &self.findings {
            let _ = writeln!(
                output,
                "{}\t{}\t{}\t{}{}",
                finding["repository"].as_str().unwrap_or("-"),
                finding["registry"].as_str().unwrap_or("-"),
                finding["package"].as_str().unwrap_or("-"),
                finding["evidence"]["summary"].as_str().map_or_else(
                    || finding["type"].as_str().unwrap_or("-").replace('-', " "),
                    str::to_owned
                ),
                finding["evidence"]["expires_at"].as_str().map_or_else(
                    String::new,
                    |expiry| format!(
                        ": {} expires {expiry}",
                        finding["evidence"]["name"].as_str().unwrap_or("token")
                    )
                )
            );
        }
        for repo in &self.repositories {
            if let Some(error) = &repo.error {
                let _ = writeln!(
                    output,
                    "{}\t-\t-\tscan incomplete: {error}",
                    repo.repository
                );
            }
            for row in repo.integrations.as_array().into_iter().flatten() {
                let _ = writeln!(output, "{} {row}", repo.repository);
            }
            if let Some(inspection) = &repo.inspection {
                for package in &inspection.packages {
                    if !package.publishable
                        || self.findings.iter().any(|finding| {
                            finding["repository"] == repo.repository
                                && finding["package"] == package.name
                                && finding["registry"] == package.registry.to_string()
                        })
                    {
                        continue;
                    }
                    let status = if package.exists_on_registry.is_none() {
                        "registry state unknown"
                    } else if package.publishing_policy.as_deref()
                        == Some("oidc-with-token-fallback")
                    {
                        "trusted publishing + token fallback"
                    } else if package.trusted_publishing == Some(true) {
                        "published with trusted publishing"
                    } else {
                        "published; trusted publishing unknown"
                    };
                    let _ = writeln!(
                        output,
                        "{}\t{}\t{}\t{status}",
                        repo.repository, package.registry, package.name
                    );
                }
            }
        }
        output
    }
}
