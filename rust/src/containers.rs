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
    let mut packages = Vec::new();
    for (registry, host) in HOSTS {
        let Some(workflow) = publishing_workflow(workflows, registry) else {
            continue;
        };
        let contents = strip_comments(&workflow.contents, "workflow.yml");
        let setting = |key: &str| {
            crate::publishers::regex(&format!(
                r#"(?m)^\s*{key}:\s*["']?(?:\./)?([\w./-]+)["']?\s*$"#
            ))
            .captures(&contents)
            .map(|c| c[1].trim_end_matches('/').to_owned())
        };
        let context = setting("context").unwrap_or_else(|| ".".into());
        let file =
            setting("file").filter(|v| v.ends_with("Dockerfile") || v.ends_with("Containerfile"));
        let Some(manifest) = dockerfiles.iter().find(|m| {
            file.as_ref().map_or_else(
                || m.rsplit_once('/').map_or(".", |(d, _)| d) == context,
                |f| f == *m,
            )
        }) else {
            continue;
        };
        let gated = registry == Registry::DockerHub && contents.contains("vars.DOCKERHUB_IMAGE");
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
        if context != "." {
            item.audit
                .insert("container_context".into(), context.into());
        }
        if gated {
            item.name = "unknown-image".into();
            item.audit
                .insert("docker_gate".into(), "indeterminate".into());
            item = item.unpublishable("DOCKERHUB_IMAGE configuration is indeterminate");
        }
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

/// Resolve names supplied by Actions variables before applying a package filter.
pub async fn resolve_images(inspection: &mut crate::model::Inspection) {
    use crate::github::{GhManager, GithubGateway};
    let repo = &inspection.repository;
    let (Some(owner), Some(name)) = (&repo.github_owner, &repo.github_repository) else {
        return;
    };
    for item in inspection
        .packages
        .iter_mut()
        .filter(|p| p.audit.contains_key("docker_gate"))
    {
        item.publishable = false;
        item.name = "unknown-image".into();
        item.audit
            .insert("docker_gate".into(), "indeterminate".into());
        item.problems = vec!["DOCKERHUB_IMAGE configuration is indeterminate".into()];
        let args = [
            "variable",
            "get",
            "DOCKERHUB_IMAGE",
            "--effective",
            "--repo",
            &format!("{owner}/{name}"),
        ]
        .map(str::to_owned);
        let Ok(result) = GhManager
            .call(&args, None, std::path::Path::new(&repo.root))
            .await
        else {
            continue;
        };
        if result["verified"] != true {
            continue;
        }
        let value = result["value"].as_str().unwrap_or_default();
        if value.is_empty() {
            item.audit.insert("docker_gate".into(), "disabled".into());
            item.problems =
                vec!["Docker publishing disabled because DOCKERHUB_IMAGE is unset".into()];
        } else if let Some(image) = docker_hub_image(&format!("DOCKERHUB_IMAGE: {value}"))
            .filter(|_| !value.contains(['\n', '\r']))
        {
            item.name = image;
            item.publishable = true;
            item.problems.clear();
            item.audit.insert("docker_gate".into(), "enabled".into());
        }
    }
}
