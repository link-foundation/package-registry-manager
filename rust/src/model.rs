use std::fmt;
use std::str::FromStr;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};

/// A supported public package registry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Registry {
    #[serde(rename = "npm")]
    Npm,
    #[serde(rename = "crates-io")]
    CratesIo,
    #[serde(rename = "pypi")]
    PyPi,
    #[serde(rename = "go-modules")]
    GoModules,
    #[serde(rename = "nuget")]
    NuGet,
    #[serde(rename = "maven-central")]
    MavenCentral,
    #[serde(rename = "packagist")]
    Packagist,
    #[serde(rename = "docker-hub")]
    DockerHub,
    #[serde(rename = "ghcr")]
    Ghcr,
    #[serde(rename = "rubygems")]
    RubyGems,
    Jsr,
    #[serde(rename = "vscode-marketplace")]
    VsCodeMarketplace,
    OpenVsx,
    ChromeWebStore,
    Cmake,
    Conan,
    Vcpkg,
    /// Swift Package Manager: Git tags of the repository, no upload.
    #[serde(rename = "swiftpm")]
    Swiftpm,
}

impl Registry {
    pub const ALL: [Self; 18] = [
        Self::Npm,
        Self::CratesIo,
        Self::PyPi,
        Self::GoModules,
        Self::NuGet,
        Self::MavenCentral,
        Self::Packagist,
        Self::DockerHub,
        Self::Ghcr,
        Self::RubyGems,
        Self::Jsr,
        Self::VsCodeMarketplace,
        Self::OpenVsx,
        Self::ChromeWebStore,
        Self::Cmake,
        Self::Conan,
        Self::Vcpkg,
        Self::Swiftpm,
    ];

    #[must_use]
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Npm => "npm",
            Self::CratesIo => "crates.io",
            Self::PyPi => "PyPI",
            Self::GoModules => "Go modules",
            Self::NuGet => "NuGet",
            Self::MavenCentral => "Maven Central",
            Self::Packagist => "Packagist",
            Self::DockerHub => "Docker Hub",
            Self::Ghcr => "GitHub Container Registry",
            Self::RubyGems => "RubyGems",
            Self::Jsr => "JSR",
            Self::VsCodeMarketplace => "VS Code Marketplace",
            Self::OpenVsx => "Open VSX",
            Self::ChromeWebStore => "Chrome Web Store",
            Self::Cmake => "CMake",
            Self::Conan => "Conan",
            Self::Vcpkg => "vcpkg",
            Self::Swiftpm => "SwiftPM",
        }
    }
}

impl fmt::Display for Registry {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Npm => "npm",
            Self::CratesIo => "crates-io",
            Self::PyPi => "pypi",
            Self::GoModules => "go-modules",
            Self::NuGet => "nuget",
            Self::MavenCentral => "maven-central",
            Self::Packagist => "packagist",
            Self::DockerHub => "docker-hub",
            Self::Ghcr => "ghcr",
            Self::RubyGems => "rubygems",
            Self::Jsr => "jsr",
            Self::VsCodeMarketplace => "vscode-marketplace",
            Self::OpenVsx => "open-vsx",
            Self::ChromeWebStore => "chrome-web-store",
            Self::Cmake => "cmake",
            Self::Conan => "conan",
            Self::Vcpkg => "vcpkg",
            Self::Swiftpm => "swiftpm",
        })
    }
}

impl FromStr for Registry {
    type Err = anyhow::Error;

    fn from_str(value: &str) -> Result<Self> {
        let normalized = value.to_ascii_lowercase().replace(['.', '_'], "-");
        match normalized.as_str() {
            "ruby" | "gem" | "rubygems" => Ok(Self::RubyGems),
            "jsr" => Ok(Self::Jsr),
            "vscode" | "vsce" | "vscode-marketplace" => Ok(Self::VsCodeMarketplace),
            "ovsx" | "open-vsx" => Ok(Self::OpenVsx),
            "chrome-web-store" => Ok(Self::ChromeWebStore),
            "cmake" => Ok(Self::Cmake),
            "conan" => Ok(Self::Conan),
            "vcpkg" => Ok(Self::Vcpkg),
            "swift" | "swiftpm" | "swift-package-manager" => Ok(Self::Swiftpm),
            "npm" => Ok(Self::Npm),
            "cargo" | "crate" | "crates" | "crates-io" => Ok(Self::CratesIo),
            "python" | "pypi" => Ok(Self::PyPi),
            "go" | "go-module" | "go-modules" => Ok(Self::GoModules),
            "dotnet" | "nuget" => Ok(Self::NuGet),
            "java" | "maven" | "maven-central" => Ok(Self::MavenCentral),
            "composer" | "php" | "packagist" => Ok(Self::Packagist),
            "docker" | "dockerhub" | "docker-hub" | "docker-io" => Ok(Self::DockerHub),
            "ghcr" | "ghcr-io" | "github-container-registry" => Ok(Self::Ghcr),
            _ => bail!(
                "unsupported registry '{value}'; expected npm, crates-io, pypi, go-modules, nuget, maven-central, packagist, docker-hub, ghcr, rubygems, jsr, vscode-marketplace, open-vsx, chrome-web-store, cmake, conan, vcpkg, or swiftpm"
            ),
        }
    }
}

/// Repository variable that selects OIDC for a publishing job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthenticationGate {
    pub variable: String,
    pub value: String,
    /// Set when the expression can never select OIDC.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ineffective: bool,
}

/// A package discovered in a repository, with its registry state when probed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Package {
    #[serde(default, flatten)]
    pub audit: std::collections::BTreeMap<String, serde_json::Value>,
    pub registry: Registry,
    pub name: String,
    pub version: Option<String>,
    /// The Python interpreter constraint from project.requires-python.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_python: Option<String>,
    pub manifest: String,
    pub publishable: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub problems: Vec<String>,
    /// Non-fatal findings, such as a GHCR workflow without `packages: write`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// The GitHub Actions workflow file that publishes this package.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    /// The jobs of `workflow` that publish this package.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workflow_jobs: Vec<String>,
    /// Reusable-workflow chains ending in the callee jobs that publish.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workflow_callees: Vec<String>,
    /// Repository variable that selects OIDC in the publishing job.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authentication_gate: Option<AuthenticationGate>,
    /// The GitHub environment of the publishing jobs, when they share one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    /// Workflow files that all publish this package, when detection cannot
    /// choose one; `--workflow` picks the trusted publisher among them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workflow_candidates: Vec<String>,
    /// Credentials a registry without OIDC publishing requires.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_requirements: Option<serde_json::Value>,
    /// Long-lived registry token secrets that workflows still read.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub token_secrets: Vec<String>,
    /// Authentication policy of the publishing workflows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publishing_policy: Option<String>,
    /// Last failed registry response, independent of package existence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_http_status: Option<u16>,
    /// Why owner-only publisher settings remain unverified.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher_settings_reason: Option<String>,
    /// Whether the registry already has the package; unset when unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exists_on_registry: Option<bool>,
    /// Whether the latest release came through trusted publishing; unset when unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trusted_publishing: Option<bool>,
    /// Stale manifest repository URLs retained for a reviewed repair proposal.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub manifest_urls: Vec<String>,
    /// Source repositories in the latest release's provenance.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub provenance_repositories: Vec<String>,
    /// Configured registry publishers; absent when settings could not be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_publishers: Option<Vec<PublisherIdentity>>,
    /// Whether authenticated settings list this repository's selected publisher.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher_settings_verified: Option<bool>,
    /// Repository disagreements, distinguished by their evidence source.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repository_mismatches: Vec<RepositoryMismatch>,
}

impl Package {
    /// Create a publishable package with no problems and unknown registry state.
    #[must_use]
    pub const fn new(
        registry: Registry,
        name: String,
        version: Option<String>,
        manifest: String,
    ) -> Self {
        Self {
            registry,
            audit: std::collections::BTreeMap::new(),
            requires_python: None,
            name,
            version,
            manifest,
            publishable: true,
            problems: Vec::new(),
            warnings: Vec::new(),
            workflow: None,
            workflow_jobs: Vec::new(),
            workflow_callees: Vec::new(),
            authentication_gate: None,
            environment: None,
            workflow_candidates: Vec::new(),
            credential_requirements: None,
            token_secrets: Vec::new(),
            publishing_policy: None,
            registry_http_status: None,
            publisher_settings_reason: None,
            exists_on_registry: None,
            trusted_publishing: None,
            manifest_urls: Vec::new(),
            provenance_repositories: Vec::new(),
            configured_publishers: None,
            publisher_settings_verified: None,
            repository_mismatches: Vec::new(),
        }
    }

    /// Mark the package as not publishable for the given reason.
    #[must_use]
    pub fn unpublishable(mut self, problem: impl Into<String>) -> Self {
        self.publishable = false;
        self.problems.push(problem.into());
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepositoryInfo {
    pub root: String,
    pub github_owner: Option<String>,
    pub github_repository: Option<String>,
    pub release_workflow: Option<String>,
    /// The workflow that deploys to GitHub Pages, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pages_workflow: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Inspection {
    pub schema_version: u8,
    pub repository: RepositoryInfo,
    pub packages: Vec<Package>,
    /// Manifests left out of `packages`; listed only when asked for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<Skipped>,
}

/// A manifest that inspection left out, such as a test fixture.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Skipped {
    /// Manifest path relative to the repository root.
    pub manifest: String,
    /// Why the manifest was left out.
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StepKind {
    Check,
    Command,
    Wait,
    Browser,
    /// A registry API call made through the automated browser's session.
    Api,
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupStep {
    pub id: String,
    pub title: String,
    pub kind: StepKind,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<CommandSpec>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Condition that must hold for the step to run, such as `package-missing`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    /// Working directory; `{worktree}` is the temporary release checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Ask before running, because the step publishes or changes secrets.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub confirm: bool,
    /// Structured registry facts, such as `secrets`, `oidc`, `state` or `namespace`.
    #[serde(default, flatten)]
    pub details: std::collections::BTreeMap<String, serde_json::Value>,
}

impl SetupStep {
    /// Create a step with no command, URL, condition, or working directory.
    #[must_use]
    pub fn new(id: &str, title: &str, kind: StepKind, description: impl Into<String>) -> Self {
        Self {
            id: id.to_owned(),
            title: title.to_owned(),
            kind,
            description: description.into(),
            command: None,
            url: None,
            when: None,
            cwd: None,
            confirm: false,
            details: std::collections::BTreeMap::new(),
        }
    }

    /// Attach a structured registry fact.
    #[must_use]
    pub fn detail(mut self, key: &str, value: serde_json::Value) -> Self {
        self.details.insert(key.to_owned(), value);
        self
    }

    /// Attach an exact argument vector.
    #[must_use]
    pub fn command(mut self, program: &str, args: &[&str]) -> Self {
        self.command = Some(CommandSpec {
            program: program.to_owned(),
            args: args.iter().map(|value| (*value).to_owned()).collect(),
        });
        self
    }

    /// Attach a URL.
    #[must_use]
    pub fn url(mut self, url: impl Into<String>) -> Self {
        self.url = Some(url.into());
        self
    }

    /// Run the step only while the condition holds.
    #[must_use]
    pub fn when(mut self, condition: &str) -> Self {
        self.when = Some(condition.to_owned());
        self
    }

    /// Run the step in the given directory.
    #[must_use]
    pub fn cwd(mut self, cwd: impl Into<String>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    /// Ask for confirmation before running the step.
    #[must_use]
    pub const fn confirmed(mut self) -> Self {
        self.confirm = true;
        self
    }
}

/// What a setup plan does for a package, given its registry state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PlanMode {
    /// Repository metadata or publishers need repair after a transfer.
    Repair,
    /// The package is missing: publish it once, then attach trusted publishing.
    Bootstrap,
    /// The package exists without trusted publishing: attach it.
    Attach,
    /// The existing package needs a release for the exact manifest version.
    Release,
    /// The missing manifest version is older than the registry's latest version.
    StaleVersion,
    /// An exact-version lookup failed or returned invalid evidence.
    UnknownVersion,
    /// Trusted publishing is already in use: nothing to do.
    Complete,
}

impl fmt::Display for PlanMode {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Repair => "repair",
            Self::Bootstrap => "bootstrap",
            Self::Attach => "attach",
            Self::Release => "release",
            Self::StaleVersion => "stale-version",
            Self::UnknownVersion => "unknown-version",
            Self::Complete => "complete",
        })
    }
}

/// Repository identity from a specific manifest, provenance, or publisher.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepositoryMismatch {
    /// Human-readable evidence source.
    pub source: String,
    /// Previous GitHub owner/repository.
    pub repository: String,
}

/// Public settings of a registry's GitHub trusted publisher.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublisherIdentity {
    /// Allowlisted provider validation and expiry evidence.
    #[serde(flatten, default)]
    pub validation: std::collections::BTreeMap<String, serde_json::Value>,
    /// npm operation grants. Older responses omit the field entirely.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<Vec<String>>,
    /// Registry identifier, used only after verifying the replacement.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// GitHub owner/repository.
    pub repository: String,
    /// Publishing workflow filename.
    pub workflow: Option<String>,
    /// Required GitHub environment, if any.
    pub environment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedPublisherPrefill {
    pub provider: String,
    pub organization: String,
    pub repository: String,
    pub workflow: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    /// `PyPI` project name for pending publishers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

/// A manual prerequisite of a plan: what was detected and what is needed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Prerequisite {
    pub id: String,
    pub title: String,
    pub detected: String,
    pub required: String,
    /// Whether the prerequisite is met; `None` when it cannot be told.
    pub ok: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupPlan {
    pub credential_policy: crate::credential_cycle::CredentialPolicy,
    pub schema_version: u8,
    pub registry: Registry,
    pub package: Package,
    pub repository: RepositoryInfo,
    pub steps: Vec<SetupStep>,
    /// Bootstrap, attach, or complete; unset when the registry state is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<PlanMode>,
    /// Manual prerequisites, listed before the steps; empty without a probe.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prerequisites: Vec<Prerequisite>,
    /// The trusted publisher to configure, serialized as `trusted_publisher`.
    /// Named `oidc_publisher` in Rust because `CodeQL`'s cleartext-logging
    /// heuristic takes any `trusted*` field for a secret, though it only holds
    /// the repository and workflow names that are printed.
    #[serde(rename = "trusted_publisher", skip_serializing_if = "Option::is_none")]
    pub oidc_publisher: Option<TrustedPublisherPrefill>,
    /// Why no steps were planned, for packages whose manifest forbids publishing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
}

/// Return the directory of a manifest relative to the repository root, or `.`.
#[must_use]
pub fn package_directory(manifest: &str) -> &str {
    manifest
        .rsplit_once('/')
        .map_or(".", |(directory, _)| directory)
}

/// Exit status and captured stdout of a command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    /// Exit code; 1 when the process was killed by a signal.
    pub code: i32,
    /// Everything the command wrote to stdout.
    pub stdout: String,
    /// What the command wrote to stderr, when it was captured.
    pub stderr: String,
    /// The command was stopped at npm's legacy `Username:` prompt.
    pub legacy_login: bool,
    /// The watched stderr reported that npm's approval session expired.
    pub approval_expired: bool,
}
