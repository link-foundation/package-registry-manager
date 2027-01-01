//! Local container publishing plans, Docker credentials, and digest verification.

use std::path::PathBuf;
use std::process::Stdio;

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::auth_urls::resolve_program;
use crate::model::{Package, Registry, SetupStep, StepKind};

/// Choices shared by the library planner and both CLI commands.
#[derive(Debug, Clone, Default, clap::Args)]
pub struct ContainerOptions {
    /// Container route: auto prefers local Docker Hub and job-scoped GHCR publishing.
    #[arg(global = true, long = "container-path", default_value = "auto", value_parser = ["auto", "local", "web", "oidc"])]
    pub path: String,
    /// Image tag; defaults to the manifest version, or latest.
    #[arg(global = true, long = "container-tag")]
    pub tag: Option<String>,
    /// Build context relative to the repository root.
    #[arg(global = true, long = "container-context", default_value = ".")]
    pub context: String,
    /// Also push latest; explicit opt-in for a versioned tag.
    #[arg(global = true, long = "container-latest")]
    pub latest: bool,
    /// Read-only Docker daemon probe, supplied before rendering the plan.
    #[arg(skip)]
    pub docker_available: bool,
}

/// Plan one container flow without reading credentials or changing registry state.
pub fn container_step(package: &Package, options: &ContainerOptions) -> Result<SetupStep> {
    let requested = if options.path.is_empty() {
        "auto"
    } else {
        &options.path
    };
    if !["auto", "local", "web", "oidc"].contains(&requested) {
        bail!("--container-path must be auto, local, web, or oidc");
    }
    if !Regex::new(
        r"^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+$",
    )?
    .is_match(&package.name)
    {
        bail!("invalid container image name");
    }
    let tag = options
        .tag
        .as_deref()
        .or(package.version.as_deref())
        .unwrap_or("latest");
    if !Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$")?.is_match(tag) {
        bail!("invalid container tag");
    }
    let selected = match requested {
        "auto" if package.registry == Registry::Ghcr => "oidc",
        "auto" if options.docker_available => "local",
        "auto"
            if (package
                .audit
                .get("workflow_oidc")
                .is_some_and(|v| v == true)
                || package.trusted_publishing == Some(true))
                && package
                    .publishing_policy
                    .as_deref()
                    .is_some_and(|policy| policy.starts_with("oidc")) =>
        {
            "oidc"
        }
        "auto" => "web",
        other => other,
    };
    let context = if options.context.is_empty() || options.context == "." {
        package
            .audit
            .get("container_context")
            .and_then(serde_json::Value::as_str)
            .unwrap_or(".")
    } else {
        &options.context
    };
    if context.starts_with('-')
        || std::path::Path::new(context).is_absolute()
        || context.split(['/', '\\']).any(|part| part == "..")
    {
        bail!("container context must be a repository-relative directory");
    }
    let policy = if package.registry == Registry::Ghcr {
        "Prefer GitHub Actions docker/login-action with GITHUB_TOKEN and packages: write; never create a registry PAT."
    } else if package
        .publishing_policy
        .as_deref()
        .is_some_and(|policy| policy.starts_with("oidc"))
    {
        "Docker Hub supports OIDC connections: docker/login-action exchanges the job identity when DOCKERHUB_OIDC_CONNECTIONID is set, and keeps a token only as fallback."
    } else {
        "Docker Hub has no OIDC connection configured; add DOCKERHUB_OIDC_CONNECTIONID or use a stored Docker credential or DOCKERHUB_TOKEN. Local unavailability or refusal uses the recorded browser flow."
    };
    Ok(SetupStep::new(
        "publish-container",
        &format!("Publish container via {selected}"),
        StepKind::Api,
        format!("Selected path: {selected}. {policy}"),
    )
    .detail("container_path", json!(selected))
    .detail("container_tag", json!(tag))
    .detail("container_context", json!(context))
    .detail("container_latest", json!(options.latest && tag != "latest")))
}

/// Bounded command output; credential helpers and login never mirror their output.
pub struct ContainerOutput {
    /// Whether the process exited successfully.
    pub success: bool,
    /// Last 64 KiB of stdout.
    pub stdout: String,
    /// Last 64 KiB of stderr.
    pub stderr: String,
}

fn emit(pending: &mut String, secret: &str, finish: bool) {
    if !secret.is_empty() {
        while let Some(index) = pending.find(secret) {
            print!("{}[redacted]", &pending[..index]);
            pending.drain(..index + secret.len());
        }
    }
    let mut count = if finish || secret.is_empty() {
        pending.len()
    } else {
        pending.len().saturating_sub(secret.len() - 1)
    };
    while !pending.is_char_boundary(count) {
        count -= 1;
    }
    print!("{}", &pending[..count]);
    pending.drain(..count);
}

async fn capture(
    mut reader: impl tokio::io::AsyncRead + Unpin,
    mirror: Option<&str>,
) -> std::io::Result<String> {
    let mut tail = Vec::new();
    let mut pending = String::new();
    let mut buffer = [0; 4096];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        if let Some(secret) = mirror {
            pending.push_str(&String::from_utf8_lossy(&buffer[..count]));
            emit(&mut pending, secret, false);
        }
        tail.extend_from_slice(&buffer[..count]);
        if tail.len() > 65536 {
            tail.drain(..tail.len() - 65536);
        }
    }
    if let Some(secret) = mirror {
        emit(&mut pending, secret, true);
    }
    Ok(String::from_utf8_lossy(&tail).into_owned())
}

/// Execute an argv directly with bounded capture and optional credential stdin.
pub async fn container_command(
    program: &str,
    args: &[&str],
    cwd: Option<&std::path::Path>,
    input: &str,
    mirror: Option<&str>,
) -> Result<ContainerOutput> {
    let mut command = tokio::process::Command::new(resolve_program(program));
    command
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let mut child = command
        .spawn()
        .context("could not start container command")?;
    let mut stdin = child.stdin.take().context("container stdin")?;
    let stdout = child.stdout.take().context("container stdout")?;
    let stderr = child.stderr.take().context("container stderr")?;
    let write = async {
        stdin.write_all(input.as_bytes()).await?;
        drop(stdin);
        Ok::<_, std::io::Error>(())
    };
    let ((), stdout, stderr, status) = tokio::try_join!(
        write,
        capture(stdout, mirror),
        capture(stderr, mirror),
        child.wait()
    )?;
    Ok(ContainerOutput {
        success: status.success(),
        stdout,
        stderr,
    })
}

/// Check Docker on PATH and daemon reachability without prompting or logging credentials.
pub async fn probe_docker() -> bool {
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        container_command(
            "docker",
            &["info", "--format", "{{.ServerVersion}}"],
            None,
            "",
            None,
        ),
    )
    .await
    .is_ok_and(|result| result.is_ok_and(|result| result.success))
}

/// A credential kept only in memory and sent over stdin.
pub struct DockerCredential {
    /// Docker account; may differ from the organization namespace.
    pub username: String,
    /// Password or access token, never an argv argument.
    pub secret: String,
}

/// Read a Docker config entry. The caller resolves the appropriate credential helper first.
#[must_use]
pub fn inline_credential(config: &Value, key: &str) -> Option<DockerCredential> {
    let auth = config["auths"][key]["auth"].as_str()?;
    let decoded = String::from_utf8(STANDARD.decode(auth).ok()?).ok()?;
    let (username, secret) = decoded.split_once(':')?;
    (!username.is_empty() && !secret.is_empty()).then(|| DockerCredential {
        username: username.into(),
        secret: secret.into(),
    })
}

/// Resolve the stored Docker Hub credential or a job-scoped GHCR token.
pub async fn docker_credential(registry: Registry) -> Result<Option<DockerCredential>> {
    let variable = |name| std::env::var(name).ok().filter(|value| !value.is_empty());
    if registry == Registry::Ghcr {
        return Ok(if variable("GITHUB_ACTIONS").as_deref() == Some("true") {
            variable("GITHUB_ACTOR")
                .zip(variable("GITHUB_TOKEN"))
                .map(|(username, secret)| DockerCredential { username, secret })
        } else {
            None
        });
    }
    if let (Some(username), Some(secret)) =
        (variable("DOCKERHUB_USERNAME"), variable("DOCKERHUB_TOKEN"))
    {
        return Ok(Some(DockerCredential { username, secret }));
    }
    let home = variable("HOME")
        .or_else(|| variable("USERPROFILE"))
        .map(PathBuf::from);
    let directory = variable("DOCKER_CONFIG")
        .map(PathBuf::from)
        .or_else(|| home.map(|home| home.join(".docker")));
    let Some(directory) = directory else {
        return Ok(None);
    };
    let text = match std::fs::read_to_string(directory.join("config.json")) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => bail!("could not read Docker credential configuration"),
    };
    let config: Value =
        serde_json::from_str(&text).context("invalid Docker credential configuration")?;
    let keys = [
        "https://index.docker.io/v1/",
        "docker.io",
        "index.docker.io",
        "https://index.docker.io/v1",
    ];
    let key = keys
        .iter()
        .copied()
        .find(|key| config["credHelpers"][key].is_string())
        .or_else(|| {
            keys.iter()
                .copied()
                .find(|key| config["auths"][key].is_object())
        })
        .unwrap_or(keys[0]);
    if let Some(helper) = config["credHelpers"][key]
        .as_str()
        .or_else(|| config["credsStore"].as_str())
    {
        if helper.is_empty()
            || !helper
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        {
            bail!("invalid Docker credential helper");
        }
        let output = match container_command(
            &format!("docker-credential-{helper}"),
            &["get"],
            None,
            &format!("{key}\n"),
            None,
        )
        .await
        {
            Ok(output) => output,
            Err(error)
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
            {
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        if !output.success {
            return Ok(None);
        }
        let value: Value = serde_json::from_str(&output.stdout)
            .context("invalid Docker credential helper response")?;
        return Ok(value["Username"]
            .as_str()
            .zip(value["Secret"].as_str())
            .filter(|(username, secret)| !username.is_empty() && !secret.is_empty())
            .map(|(username, secret)| DockerCredential {
                username: username.into(),
                secret: secret.into(),
            }));
    }
    Ok(inline_credential(&config, key))
}

/// Verify that the remote manifest digest equals the digest Docker just pushed.
pub fn verify_digest(push: &str, remote: &str, previous: Option<&str>) -> Result<String> {
    let expression = Regex::new(r"digest:\s*(sha256:[a-f0-9]{64})")?;
    let pushed = expression
        .captures(push)
        .context("docker push returned no digest")?[1]
        .to_owned();
    let digest = Regex::new(r"sha256:[a-f0-9]{64}")?
        .find(remote)
        .map(|value| value.as_str().to_owned());
    if digest.as_deref() != Some(&pushed) || previous.is_some_and(|previous| previous != pushed) {
        bail!("remote digest mismatch");
    }
    Ok(pushed)
}
