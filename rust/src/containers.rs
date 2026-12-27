//! Docker Hub and GitHub Container Registry image detection.

use regex::Regex;

use crate::model::{Package, Registry};
use crate::publishers::token_secrets;
use crate::source_code::strip_comments;
use crate::workflows::{grants_packages_write, publishing_workflow, Workflow};

/// File names that describe a container image.
pub const CONTAINER_FILES: [&str; 2] = ["Dockerfile", "Containerfile"];

const HOSTS: [(Registry, &str); 2] = [
    (Registry::DockerHub, r"docker\.io"),
    (Registry::Ghcr, r"ghcr\.io"),
];

/// Describe Docker Hub and GHCR images built from a Dockerfile and pushed by a
/// GitHub Actions workflow. `dockerfiles` are repository-relative paths.
#[must_use]
pub fn container_packages(
    dockerfiles: &[String],
    workflows: &[Workflow],
    owner: Option<&str>,
    repository: Option<&str>,
) -> Vec<Package> {
    let Some(manifest) = dockerfiles.iter().min_by(|left, right| {
        (left.split('/').count(), left.as_str()).cmp(&(right.split('/').count(), right.as_str()))
    }) else {
        return Vec::new();
    };
    let mut packages = Vec::new();
    for (registry, host) in HOSTS {
        let Some(workflow) = publishing_workflow(workflows, registry) else {
            continue;
        };
        let contents = strip_comments(&workflow.contents, "workflow.yml");
        let name = if registry == Registry::DockerHub {
            docker_hub_image(&contents)
        } else {
            None
        }
        .or_else(|| literal_image(&contents, host))
        .or_else(|| default_image(owner, repository));
        let mut item = Package::new(
            registry,
            name.clone().unwrap_or_else(|| "unknown-image".to_owned()),
            None,
            manifest.clone(),
        );
        item.workflow = Some(workflow.name.clone());
        item.token_secrets = token_secrets(workflows, registry)
            .into_iter()
            .map(|secret| secret.secret)
            .collect();
        if registry == Registry::DockerHub {
            if let Some(authentication) = docker_hub_authentication(&workflow.contents) {
                item.audit
                    .insert("workflow_oidc".into(), authentication.trusted.into());
                item.publishing_policy = Some(authentication.policy.into());
                if !authentication.id_token {
                    item.warnings.push(format!(
                        "{} reads DOCKERHUB_OIDC_CONNECTIONID but does not grant id-token: write, so docker/login-action cannot exchange the GitHub identity for a Docker Hub token",
                        workflow.name
                    ));
                }
            }
        }
        if name.is_none() {
            item = item.unpublishable(
                "the image name could not be derived from the workflow or a GitHub remote",
            );
        }
        if registry == Registry::Ghcr && !grants_packages_write(&workflow.contents) {
            item.warnings.push(format!(
                "{} does not grant packages: write, so GITHUB_TOKEN cannot push to ghcr.io",
                workflow.name
            ));
        }
        packages.push(item);
    }
    packages
}

/// Docker Hub authentication detected from the workflow.
pub struct DockerHubAuthentication {
    /// Whether the job can exchange its GitHub identity for a Docker Hub token.
    pub trusted: bool,
    /// `oidc-only`, `oidc-with-token-fallback`, or `authentication-unverified`.
    pub policy: &'static str,
    /// Whether the workflow grants `id-token: write`.
    pub id_token: bool,
}

/// Detect a Docker Hub OIDC connection; a token secret can remain as fallback.
#[must_use]
pub fn docker_hub_authentication(contents: &str) -> Option<DockerHubAuthentication> {
    let text = strip_comments(contents, "workflow.yml");
    if !Regex::new(r"\bDOCKERHUB_OIDC_CONNECTIONID\b")
        .expect("static pattern")
        .is_match(&text)
    {
        return None;
    }
    let id_token = Regex::new(r"id-token:\s*write|permissions:\s*write-all")
        .expect("static pattern")
        .is_match(&text);
    let token = Regex::new(r"secrets\.(?:DOCKERHUB_TOKEN|DOCKER_HUB_TOKEN|DOCKER_PASSWORD)\b")
        .expect("static pattern")
        .is_match(&text);
    Some(DockerHubAuthentication {
        trusted: id_token,
        policy: if id_token {
            if token {
                "oidc-with-token-fallback"
            } else {
                "oidc-only"
            }
        } else {
            "authentication-unverified"
        },
        id_token,
    })
}

/// Docker Hub workflows usually keep the image in `DOCKERHUB_IMAGE`.
fn docker_hub_image(contents: &str) -> Option<String> {
    let captures =
        Regex::new(r#"(?im)^\s*DOCKERHUB_IMAGE\s*:\s*["']?([a-z0-9][a-z0-9._/-]*)["']?\s*$"#)
            .expect("static pattern")
            .captures(contents)?;
    let image = captures[1].to_lowercase();
    Regex::new(r"^[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$")
        .expect("static pattern")
        .is_match(&image)
        .then_some(image)
}

fn literal_image(contents: &str, host: &str) -> Option<String> {
    Regex::new(&format!(
        r"(?i)\b{host}/([a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._/-]*[a-z0-9])"
    ))
    .expect("static pattern must compile")
    .captures(contents)
    .map(|captures| captures[1].to_lowercase())
}

fn default_image(owner: Option<&str>, repository: Option<&str>) -> Option<String> {
    Some(format!("{}/{}", owner?, repository?).to_lowercase())
}
