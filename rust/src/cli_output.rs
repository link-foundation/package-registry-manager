//! Text and JSON rendering for inspection and setup plans.
use std::fmt::Write as _;
use std::io::{self, Write};

use anyhow::Result;
use package_registry_manager::prerequisites::render_prerequisites;
use package_registry_manager::{Inspection, Package, PlanMode, Registry, SetupPlan};

use super::OutputFormat;

pub fn output_inspection(
    inspection: &Inspection,
    format: OutputFormat,
    audit: &serde_json::Value,
    integrations: &serde_json::Value,
) -> Result<()> {
    match format {
        OutputFormat::Json => {
            write_stdout(&format!(
                "{}\n",
                serde_json::to_string_pretty(&{
                    let mut document = serde_json::to_value(inspection)?;
                    if !integrations.is_null() {
                        document["integrations"] = integrations.clone();
                    }
                    if !audit.is_null() {
                        document["branch_protection"] = audit.clone();
                    }
                    document
                })?
            ))?;
        }
        OutputFormat::Text => {
            let mut output = format!("Repository: {}\n", inspection.repository.root);
            for row in integrations.as_array().into_iter().flatten() {
                writeln!(output, "{row}")?;
            }
            if let Some(summary) = audit["summary"].as_str() {
                output.push_str(summary);
                output.push('\n');
            }
            if inspection.packages.is_empty() {
                output.push_str("No supported package manifests found.\n");
            }
            for package in &inspection.packages {
                let mut details = vec![
                    package.manifest.as_str(),
                    if package.publishable {
                        "publishable"
                    } else {
                        "not publishable"
                    },
                ];
                match package.exists_on_registry {
                    Some(true) => details.push("published"),
                    Some(false) => details.push("not published yet"),
                    None => {}
                }
                if package.publishing_policy.as_deref() == Some("oidc-with-token-fallback") {
                    details.push("trusted publishing + token fallback");
                }
                if matches!(package.registry, Registry::CratesIo | Registry::Npm)
                    && package.exists_on_registry == Some(true)
                {
                    details.push(
                        match (
                            package.publisher_settings_verified,
                            package.trusted_publishing,
                        ) {
                            (Some(true), Some(true)) => "configured and exercised",
                            (Some(true), _) => "configured, not yet exercised by a release",
                            _ if package.configured_publishers.is_some() => {
                                "requested publisher not configured"
                            }
                            (_, Some(true))
                                if package.registry == Registry::Npm
                                    && package.publisher_settings_reason.is_none() =>
                            {
                                "trusted publishing (latest release verified, settings unknown)"
                            }
                            _ => package
                                .publisher_settings_reason
                                .as_deref()
                                .unwrap_or("publisher settings unknown"),
                        },
                    );
                } else if package.trusted_publishing == Some(true)
                    && package.publishing_policy.as_deref() != Some("oidc-with-token-fallback")
                {
                    details.push("trusted publishing");
                }
                writeln!(
                    output,
                    "- {}: {} ({})",
                    package.registry,
                    package.name,
                    details.join(", ")
                )?;
                if let Some(status) = package.registry_http_status {
                    writeln!(output, "  registry state unknown (HTTP {status})")?;
                }
                if let (Some(workflow), true) = (&package.workflow, package.publishable) {
                    writeln!(
                        output,
                        "  workflow: {}",
                        publisher_summary(
                            workflow,
                            &package.workflow_jobs,
                            package.environment.as_deref()
                        )
                    )?;
                }
                for warning in &package.warnings {
                    writeln!(output, "  warning: {warning}")?;
                }
            }
            for item in &inspection.skipped {
                writeln!(output, "skipped {}: {}", item.manifest, item.reason)?;
            }
            write_stdout(&output)?;
        }
    }
    Ok(())
}

/// Describe a trusted-publisher workflow with its jobs and environment.
fn publisher_summary(workflow: &str, jobs: &[String], environment: Option<&str>) -> String {
    let mut details = Vec::new();
    if !jobs.is_empty() {
        let label = if jobs.len() > 1 { "jobs" } else { "job" };
        details.push(format!("{label} {}", jobs.join(", ")));
    }
    if let Some(environment) = environment {
        details.push(format!("environment {environment}"));
    }
    if details.is_empty() {
        workflow.to_owned()
    } else {
        format!("{workflow} ({})", details.join("; "))
    }
}

/// The detected jobs, unless `--workflow` chose a different workflow file.
fn trusted_jobs<'a>(package: &'a Package, workflow: &str) -> &'a [String] {
    if package.workflow.as_deref() == Some(workflow) {
        &package.workflow_jobs
    } else {
        &[]
    }
}

pub fn output_plans(plans: &[SetupPlan], format: OutputFormat) -> Result<()> {
    match format {
        OutputFormat::Json => {
            write_stdout(&format!("{}\n", serde_json::to_string_pretty(plans)?))?;
        }
        OutputFormat::Text => {
            let mut output = String::new();
            for plan in plans {
                for row in plan
                    .package
                    .audit
                    .get("distribution")
                    .and_then(|d| d["integrations"].as_array())
                    .into_iter()
                    .flatten()
                {
                    writeln!(output, "{row}")?;
                }
                let mode = plan.mode.map_or_default(|mode| format!(" ({mode})"));
                writeln!(output, "{}: {}{mode}", plan.registry, plan.package.name)?;
                writeln!(
                    output,
                    "  credentials: {}",
                    plan.credential_policy.description
                )?;
                if plan.mode == Some(PlanMode::Complete) {
                    writeln!(output, "  trusted publishing is configured")?;
                }
                if let Some(reason) = &plan.skipped_reason {
                    writeln!(output, "  skipped: {reason}")?;
                }
                if let Some(publisher) = &plan.oidc_publisher {
                    let jobs = trusted_jobs(&plan.package, &publisher.workflow);
                    writeln!(
                        output,
                        "  trusted publisher: {}",
                        publisher_summary(
                            &publisher.workflow,
                            jobs,
                            publisher.environment.as_deref()
                        )
                    )?;
                }
                for warning in &plan.package.warnings {
                    writeln!(output, "  warning: {warning}")?;
                }
                for line in render_prerequisites(&plan.prerequisites) {
                    writeln!(output, "{line}")?;
                }
                for (index, step) in plan.steps.iter().enumerate() {
                    let when = step
                        .when
                        .as_ref()
                        .map_or_default(|when| format!(" [when {when}]"));
                    writeln!(output, "  {}. {}{when}", index + 1, step.title)?;
                    if matches!(
                        step.id.as_str(),
                        "publish-container"
                            | "recover-release"
                            | "pack"
                            | "verify-bins"
                            | "enable-oidc-variable"
                    ) {
                        writeln!(output, "     {}", step.description)?;
                    }
                    if let Some(command) = &step.command {
                        let cwd = step
                            .cwd
                            .as_ref()
                            .filter(|cwd| cwd.as_str() != ".")
                            .map_or_default(|cwd| format!("(in {cwd}) "));
                        writeln!(
                            output,
                            "     $ {cwd}{} {}",
                            command.program,
                            command.args.join(" ")
                        )?;
                    }
                    if let Some(url) = &step.url {
                        writeln!(output, "     {url}")?;
                    }
                }
            }
            write_stdout(&output)?;
        }
    }
    Ok(())
}

fn write_output(writer: &mut impl Write, output: &str) -> io::Result<()> {
    match writer
        .write_all(output.as_bytes())
        .and_then(|()| writer.flush())
    {
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(()),
        result => result,
    }
}

pub fn write_stdout(output: &str) -> io::Result<()> {
    write_output(&mut io::stdout(), output)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct BrokenPipeWriter;

    impl Write for BrokenPipeWriter {
        fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
            Err(io::Error::from(io::ErrorKind::BrokenPipe))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn broken_pipe_is_a_clean_exit() {
        assert!(write_output(&mut BrokenPipeWriter, "output\n").is_ok());
    }
}
