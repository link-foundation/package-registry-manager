//! Execute local Docker publishing and record browser fallback flows.

use super::{is_yes, prompt, Session};
use crate::container_publish::{container_command, docker_credential, probe_docker, verify_digest};
use crate::model::{Registry, SetupStep, StepKind};
use anyhow::{bail, Result};
use serde_json::{json, Value};

#[allow(clippy::future_not_send)]
impl Session<'_> {
    pub(super) async fn publish_container(&mut self, step: &SetupStep) -> Result<()> {
        let mut selected = step.details["container_path"]
            .as_str()
            .unwrap_or("web")
            .to_owned();
        println!("Selected path for {}: {selected}", self.plan.package.name);
        if selected == "local" && !probe_docker().await {
            println!("Docker CLI/daemon unavailable; selected path: web");
            selected = "web".into();
        }
        if selected == "local"
            && !self.options.yes
            && !is_yes(&prompt("Build and push this container locally? [y/N] ")?)
        {
            println!("Local publishing declined; selected path: web");
            selected = "web".into();
        }
        if selected != "local" {
            return self.container_browser_flow(step, &selected).await;
        }
        let Some(credential) = docker_credential(self.plan.registry).await? else {
            println!("No usable stored credential; selected path: web");
            return self.container_browser_flow(step, "web").await;
        };
        let host = if self.plan.registry == Registry::Ghcr {
            "ghcr.io"
        } else {
            "docker.io"
        };
        let image = format!("{host}/{}", self.plan.package.name);
        let tag = step.details["container_tag"].as_str().unwrap_or("latest");
        let context = step.details["container_context"].as_str().unwrap_or(".");
        let reference = format!("{image}:{tag}");
        // Authentication arguments never enter the general command logger.
        println!("$ docker \"login\" {host:?} \"--username\" \"[redacted]\" \"--password-stdin\"");
        let login = container_command(
            "docker",
            &[
                "login",
                host,
                "--username",
                &credential.username,
                "--password-stdin",
            ],
            Some(self.options.repository),
            &format!("{}\n", credential.secret),
            None,
        )
        .await?;
        println!(
            "{}",
            format!("{}{}", login.stdout, login.stderr)
                .replace(&credential.secret, "[redacted]")
                .replace(&credential.username, "[redacted]")
        );
        if !login.success {
            bail!("docker login failed");
        }
        self.docker(
            &[
                "build",
                "--file",
                &self.plan.package.manifest,
                "--tag",
                &reference,
                context,
            ],
            "",
            &credential.secret,
        )
        .await?;
        let mut targets = vec![reference.clone()];
        if step.details["container_latest"] == true {
            targets.push(format!("{image}:latest"));
        }
        let mut previous = None;
        for target in targets {
            if target != reference {
                self.docker(&["tag", &reference, &target], "", &credential.secret)
                    .await?;
            }
            let pushed = self
                .docker(&["push", &target], "", &credential.secret)
                .await?;
            let remote = self
                .docker(
                    &[
                        "buildx",
                        "imagetools",
                        "inspect",
                        &target,
                        "--format",
                        "{{json .Manifest.Digest}}",
                    ],
                    "",
                    &credential.secret,
                )
                .await?;
            previous = Some(verify_digest(&pushed, &remote, previous.as_deref())?);
        }
        println!(
            "Published {reference}; verified digest {}",
            previous.unwrap_or_default()
        );
        Ok(())
    }

    async fn docker(&self, args: &[&str], input: &str, secret: &str) -> Result<String> {
        println!(
            "$ docker {}",
            args.iter()
                .map(|arg| format!("{arg:?}"))
                .collect::<Vec<_>>()
                .join(" ")
        );
        let output = container_command(
            "docker",
            args,
            Some(self.options.repository),
            input,
            Some(secret),
        )
        .await?;
        let combined = format!("{}{}", output.stdout, output.stderr);
        if !output.success {
            bail!("docker {} failed", args[0]);
        }
        Ok(combined)
    }

    async fn container_browser_flow(&mut self, step: &SetupStep, selected: &str) -> Result<()> {
        let name = self.plan.package.name.clone();
        let hub = self.plan.registry == Registry::DockerHub;
        let url = if selected == "oidc" {
            format!(
                "https://github.com/{}/{}/actions",
                self.plan
                    .repository
                    .github_owner
                    .as_deref()
                    .unwrap_or("<owner>"),
                self.plan
                    .repository
                    .github_repository
                    .as_deref()
                    .unwrap_or("<repository>")
            )
        } else if hub {
            format!("https://hub.docker.com/r/{name}")
        } else {
            format!(
                "https://github.com/{}?tab=packages",
                name.split('/').next().unwrap_or_default()
            )
        };
        let tag = step.details["container_tag"].as_str().unwrap_or("latest");
        let mut steps = if selected == "oidc" {
            vec![
                json!({"id":"workflow", "url":url, "description":format!("Use {}: permissions: packages: write; docker/login-action with registry: ghcr.io, username: ${{{{ github.actor }}}}, password: ${{{{ secrets.GITHUB_TOKEN }}}}. Build and push ghcr.io/{name}:{tag}; inspect the resulting registry digest. GITHUB_TOKEN is job-scoped authentication, not an OIDC exchange.", self.plan.package.workflow.as_deref().unwrap_or("a reviewed publishing workflow"))}),
            ]
        } else {
            vec![
                json!({"id":"sign-in", "url":if hub { "https://hub.docker.com/login" } else { "https://github.com/login" }, "description":"Sign in using the existing browser sign-in flow."}),
                json!({"id":"create-repository", "url":if hub { format!("https://hub.docker.com/repository/create?namespace={}", name.split('/').next().unwrap_or_default()) } else { url.clone() }, "description":format!("Create {name} if missing, or verify its namespace and visibility if it exists.")}),
                json!({"id":"verify-repository", "url":url, "description":format!("Review the repository push instructions. Publish {tag} from a Docker-capable machine or the release workflow, then verify the tag and digest in the registry UI. The web UI cannot build or upload an image itself.")}),
            ]
        };
        let directory = self
            .options
            .repository
            .join(".package-registry-manager/container-flows");
        std::fs::create_dir_all(&directory)?;
        let file = directory.join(format!(
            "{}-{}.json",
            self.plan.registry,
            name.replace('/', "_")
        ));
        let mut record = json!({"schema_version":1,"registry":self.plan.registry,"package":name,"path":selected,"tag":tag,"steps":steps});
        let save = |record: &Value| -> Result<()> {
            use std::io::Write;
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            options
                .open(&file)?
                .write_all(serde_json::to_string_pretty(record)?.as_bytes())?;
            Ok(())
        };
        save(&record)?;
        for (index, item) in steps.iter_mut().enumerate() {
            let id = item["id"].as_str().unwrap_or_default();
            let description = item["description"].as_str().unwrap_or_default();
            println!("{description}");
            self.browser_step(
                &SetupStep::new(id, id, StepKind::Browser, description)
                    .url(item["url"].as_str().unwrap_or_default()),
            )
            .await?;
            item["completed"] = json!(true);
            record["steps"][index] = item.clone();
            save(&record)?;
        }
        println!("Reusable flow: {}", file.display());
        self.incomplete
            .push(json!({"step":"publish-container", "status":"unverified", "reason":"container publication digest has not been verified by the CLI"}));
        Ok(())
    }
}
