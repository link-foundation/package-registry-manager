//! Account CLI orchestration; GitHub discovery is delegated to gh-manager.
use super::{
    output_plans, parse_browser_options, write_stdout, Args, BrowserArgs, Commands, OutputFormat,
};
use anyhow::{bail, Context, Result};
use package_registry_manager::github::GhManager;
use package_registry_manager::organization_scan::{
    scan_repositories_with_checkpoints, ScanReport, ScanStatus, ScannedRepository,
};
use package_registry_manager::{
    plan::{build_plans_with, PlanOptions},
    prerequisites::probe_environment,
    registry_state::{Endpoints, RegistryClient},
    setup::{execute_plans_with_output, BrowserMode, ExecuteOptions},
    Registry,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

fn secret_repositories(
    plans: &[package_registry_manager::model::SetupPlan],
    template: Option<&str>,
    rotation: Option<(&str, &BTreeSet<String>)>,
) -> Result<BTreeMap<String, Vec<String>>> {
    let mut groups: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for plan in plans {
        let Some(provider) =
            package_registry_manager::credential_browser::token_provider(plan.registry)
        else {
            continue;
        };
        let contents = std::fs::read_to_string(
            std::path::Path::new(&plan.repository.root).join(".package-registry-manager.json"),
        )
        .or_else(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                Ok("{}".into())
            } else {
                Err(error)
            }
        })?;
        let settings: serde_json::Value = serde_json::from_str(&contents)?;
        if settings["tokens"][plan.registry.to_string()]["level"] == "repo" {
            continue;
        }
        let slug = format!(
            "{}/{}",
            plan.repository.github_owner.as_deref().unwrap_or_default(),
            plan.repository
                .github_repository
                .as_deref()
                .unwrap_or_default()
        );
        let name = package_registry_manager::ci_credential_cycle::secret_name(
            rotation
                .map(|(secret, _)| secret)
                .or(template)
                .or_else(|| settings["tokens"][plan.registry.to_string()]["secret"].as_str())
                .or_else(|| plan.package.token_secrets.first().map(String::as_str))
                .unwrap_or(provider.secret),
            plan.registry,
            &slug,
        )?;
        let targets = groups
            .entry(format!("{}:{name}", plan.registry))
            .or_default();
        if !targets.contains(&slug) {
            targets.push(slug);
        }
    }
    if let Some((secret, consumers)) = rotation {
        groups.insert(
            format!("crates-io:{secret}"),
            consumers.iter().cloned().collect(),
        );
    }
    Ok(groups)
}

async fn prepare(repo: &ScannedRepository) -> Result<()> {
    let inspection = repo.inspection.as_ref().expect("selected inspection");
    let root = std::path::Path::new(&inspection.repository.root);
    std::fs::remove_dir_all(root.join(".git"))?;
    let branch = repo
        .default_branch
        .as_deref()
        .context("repository has no default branch")?;
    let url = format!("https://github.com/{}.git", repo.repository);
    for args in [
        vec!["init", "--quiet"],
        vec!["remote", "add", "origin", &url],
        vec!["fetch", "--quiet", "--depth=1", "origin", branch],
        vec!["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"],
    ] {
        let output = tokio::process::Command::new("git")
            .args(args)
            .current_dir(root)
            .output()
            .await?;
        if !output.status.success() {
            bail!("cannot prepare {} for setup", repo.repository);
        }
    }
    Ok(())
}

#[allow(clippy::future_not_send)] // Browser Commander's CDP transport is intentionally !Sync.
pub async fn run(args: &Args) -> Result<()> {
    if matches!(args.command, Commands::Inspect) && matches!(args.format, OutputFormat::Text) {
        write_stdout("Repository\tRegistry\tPackage\tFinding\n")?;
    }
    let endpoints = Endpoints::from_env();
    let client = RegistryClient::new(endpoints.clone(), args.verbose);
    let mut scan = scan_repositories_with_checkpoints(
        &GhManager,
        args.org.as_deref(),
        args.user.as_deref(),
        args.offline || matches!(args.command, Commands::Status(_)),
        &client,
        args.verbose,
        args.rotate_token.is_some() || args.migrate,
        args.scan_checkpoint.as_deref(),
        true,
        |item, findings, _, _| {
            if !args.verify_publishers
                && matches!(args.command, Commands::Inspect)
                && matches!(args.format, OutputFormat::Text)
            {
                let report = ScanReport {
                    schema_version: 1,
                    github_owner: String::new(),
                    repositories: vec![item.clone()],
                    findings: findings.to_vec(),
                    skipped_archived: Vec::new(),
                };
                let rendered = report.render();
                write_stdout(rendered.split_once('\n').map_or("", |(_, rows)| rows))?;
            }
            Ok(())
        },
    )
    .await?;
    if !args.offline && matches!(args.command, Commands::Inspect) {
        for repo in &scan.report.repositories {
            let Some(inspection) = &repo.inspection else {
                continue;
            };
            let failed = scan
                .report
                .findings
                .iter()
                .filter(|f| f["repository"] == repo.repository)
                .filter_map(|f| f["evidence"]["runId"].as_u64())
                .collect();
            let evidence = Box::pin(crate::branch_audit::audit(
                inspection,
                repo.default_branch.as_deref(),
                vec![],
                failed,
            ))
            .await;
            if let Some(summary) = evidence["summary"].as_str() {
                if !args.verify_publishers && matches!(args.format, OutputFormat::Text) {
                    write_stdout(&format!("{}\t-\t-\t{summary}\n", repo.repository))?;
                }
                scan.report.findings.push(serde_json::json!({"type":"branch-protection","repository":repo.repository,"evidence":evidence}));
            }
        }
    }
    if let Commands::Status(options) = &args.command {
        // Account discovery has already resolved the canonical repository.
        // Probe the requested packages only and leave all release reads to status.
        for repo in &mut scan.report.repositories {
            if let Some(inspection) = &mut repo.inspection {
                options.select(inspection, args.container.tag.as_deref());
                if !(args.offline
                    || args.verify_publishers && inspection.repository.root.starts_with("https://"))
                {
                    *inspection = client.probe_known_repository(inspection).await;
                }
            }
        }
    }
    if args.verify_publishers {
        let (browser, profile) = super::verification_browser(args)?;
        let mut live_settings = super::LiveSettings::new();
        scan.report.findings.retain(|f| f.get("package").is_none());
        for (index, repo) in scan.report.repositories.iter_mut().enumerate() {
            if let Some(inspection) = &mut repo.inspection {
                if inspection.repository.root.starts_with("https://") {
                    let root = scan.workspace.path().join(index.to_string());
                    std::fs::create_dir_all(&root)?;
                    inspection.repository.root = root.to_string_lossy().into_owned();
                    *inspection = client.probe_known_repository(inspection).await;
                }
                let (registries, package) = args.command.verification_scope();
                super::verify_publishers(
                    &mut live_settings,
                    inspection,
                    &browser,
                    &profile,
                    args.verbose,
                    registries,
                    package,
                )
                .await?;
                if matches!(args.command, Commands::Status(_)) {
                    Box::pin(super::status::web::verify(
                        inspection,
                        &browser,
                        &profile,
                        args.verbose,
                    ))
                    .await;
                }
                scan.report
                    .findings
                    .extend(package_registry_manager::organization_scan::findings(
                        inspection,
                    ));
            }
        }
        if matches!(args.command, Commands::Inspect) && matches!(args.format, OutputFormat::Text) {
            let rendered = scan.report.render();
            write_stdout(rendered.split_once('\n').map_or("", |(_, rows)| rows))?;
        }
    }
    if let Some(days) = args.token_expiry_days {
        let tokens =
            package_registry_manager::setup::read_account_token_inventory(scan.workspace.path())
                .await?;
        let findings = package_registry_manager::crates_tokens::token_expiry_findings(
            &tokens,
            &scan.report.github_owner,
            i64::from(days),
            time::OffsetDateTime::now_utc(),
        )?;
        if matches!(args.command, Commands::Inspect) && matches!(args.format, OutputFormat::Text) {
            let report = ScanReport {
                schema_version: 1,
                github_owner: scan.report.github_owner.clone(),
                repositories: Vec::new(),
                findings: findings.clone(),
                skipped_archived: Vec::new(),
            };
            let rendered = report.render();
            write_stdout(rendered.split_once('\n').map_or("", |(_, rows)| rows))?;
        }
        scan.report.findings.extend(findings);
    }
    if let Commands::Status(options) = &args.command {
        use serde_json::json;
        let mut reports = Vec::new();
        let mut errors = Vec::new();
        let mut packages = Vec::new();
        for repo in &scan.report.repositories {
            if repo.error.is_some()
                || !repo.errors.is_empty()
                || repo.inspection.is_none()
                || repo.status == Some(ScanStatus::Incomplete)
            {
                errors.push(
                    json!({"repository":repo.repository,"error":repo.error,"details":repo.errors}),
                );
            }
            if let Some(inspection) = &repo.inspection {
                let mut report = Box::pin(options.report(
                    args,
                    inspection,
                    repo.default_branch.as_deref(),
                    &client,
                ))
                .await?;
                report["repository"]["root"] =
                    json!(format!("https://github.com/{}", repo.repository));
                packages.extend(report["packages"].as_array().into_iter().flatten().cloned());
                reports.push(report);
            }
        }
        let mut output = json!({"schema_version":1,"account":scan.report.github_owner,"repositories":reports,"errors":errors});
        super::status::summarize(&mut output, &packages, !errors.is_empty());
        output["summary"]["repositories"] = json!(reports.len());
        return options.output(&output, args.format);
    }
    if matches!(args.command, Commands::Inspect) {
        scan.report.public_paths();
        match args.format {
            OutputFormat::Json => write_stdout(&format!(
                "{}\n",
                serde_json::to_string_pretty(&scan.report)?
            ))?,
            OutputFormat::Text => {
                for slug in &scan.report.skipped_archived {
                    write_stdout(&format!("{slug}\t-\t-\tskipped archived\n"))?;
                }
                let errors: Vec<_> = scan
                    .report
                    .repositories
                    .iter()
                    .filter(|repo| repo.error.is_some())
                    .collect();
                write_stdout(&format!(
                    "Scanned {} repositories; {} with errors.\n",
                    scan.report.repositories.len(),
                    errors.len()
                ))?;
                for repo in errors {
                    write_stdout(&format!(
                        "{}: {}\n",
                        repo.repository,
                        repo.error.as_deref().unwrap_or_default()
                    ))?;
                }
            }
        }
        if scan
            .report
            .repositories
            .iter()
            .any(|repo| repo.error.is_some())
        {
            bail!("some repositories could not be scanned; see scan errors");
        }
        return Ok(());
    }
    let (registry, verify_release, package, manual, publisher) = match &args.command {
        Commands::Plan {
            registry,
            verify_release,
            package,
            manual,
            publisher,
            ..
        } => (
            registry.iter().copied().collect::<BTreeSet<_>>(),
            *verify_release,
            package.as_deref(),
            *manual,
            publisher,
        ),
        Commands::Setup {
            registry,
            all,
            package,
            verify_release,
            manual,
            publisher,
            ..
        } => {
            if (!all && args.rotate_token.is_none() && !args.migrate) || package.is_some() {
                bail!("account setup requires --all without --package");
            }
            (
                registry.iter().copied().collect(),
                *verify_release,
                None,
                *manual,
                publisher,
            )
        }
        Commands::Inspect | Commands::Status(_) => unreachable!(),
    };
    let environment = probe_environment(
        args.offline,
        args.verbose,
        scan.report
            .repositories
            .iter()
            .filter_map(|repo| repo.inspection.as_ref())
            .flat_map(|inspection| &inspection.packages)
            .any(|package| package.registry == Registry::Npm),
        &endpoints,
    )
    .await;
    let python = if scan
        .report
        .repositories
        .iter()
        .filter_map(|repo| repo.inspection.as_ref())
        .flat_map(|inspection| &inspection.packages)
        .any(|package| package.registry == Registry::PyPi)
    {
        Some(package_registry_manager::python::probe_python(args.verbose).await)
    } else {
        None
    };
    let mut plans = Vec::new();
    let mut rotation_consumers = BTreeSet::new();
    for repo in &mut scan.report.repositories {
        if args.migrate && repo.error.is_some() {
            eprintln!(
                "{}: skipped migration: {}",
                repo.repository,
                repo.error.as_deref().unwrap_or_default()
            );
            continue;
        }
        let Some(inspection) = &repo.inspection else {
            continue;
        };
        let mut inspection = inspection.clone();
        let rotation_consumer = if let Some(secret) = &args.rotate_token {
            let reference = regex::Regex::new(&format!(r"\bsecrets\.{secret}\b"))?;
            package_registry_manager::workflows::read_workflows(std::path::Path::new(
                &inspection.repository.root,
            ))?
            .iter()
            .any(|workflow| reference.is_match(&workflow.contents))
        } else {
            false
        };
        if rotation_consumer {
            rotation_consumers.insert(repo.repository.clone());
        }
        if matches!(args.command, Commands::Setup { .. }) {
            inspection.packages.retain(|package| {
                if args.migrate {
                    return matches!(
                        package.registry,
                        Registry::CratesIo | Registry::Npm | Registry::PyPi
                    );
                }
                if args.rotate_token.is_some() {
                    return package.registry == Registry::CratesIo && rotation_consumer;
                }
                scan.report.findings.iter().any(|finding| {
                    finding["repository"] == repo.repository
                        && (finding["package"].is_null() || finding["package"] == package.name)
                })
            });
        }
        let workflow = match publisher.workflow(std::path::Path::new(&inspection.repository.root)) {
            Ok(workflow) => workflow,
            Err(error) => {
                repo.status = Some(ScanStatus::Incomplete);
                repo.error = Some(repo.error.as_ref().map_or_else(
                    || error.to_string(),
                    |previous| format!("{previous}; {error}"),
                ));
                repo.errors
                    .push(serde_json::json!({"stage":"plan","message":error.to_string()}));
                continue;
            }
        };
        let options = PlanOptions {
            container: {
                let mut container = args.container.clone();
                container.docker_available = (container.path == "auto"
                    || container.path.is_empty())
                    && inspection.packages.iter().any(|package| {
                        package.registry == Registry::DockerHub
                            && (registry.is_empty() || registry.contains(&Registry::DockerHub))
                    })
                    && package_registry_manager::container_publish::probe_docker().await;
                container
            },
            migrate: args.migrate,
            delete_token_secrets: args.delete_token_secrets,
            rotate_token: args.rotate_token.clone(),
            python: python.clone(),
            add_publish_job: publisher.add_publish_job,
            verify_release,
            workflow,
            publisher_environment: publisher.environment()?,
            endpoints: endpoints.clone(),
            environment: Some(environment.clone()),
            manual,
            ..PlanOptions::default()
        };
        plans.extend(
            build_plans_with(&inspection, &registry, &options)
                .into_iter()
                .filter(|plan| {
                    plan.package.publishable && package.is_none_or(|name| plan.package.name == name)
                }),
        );
    }
    plans.sort_by_key(|plan| plan.registry != Registry::Npm);
    if args.rotate_token.is_some()
        && scan
            .report
            .repositories
            .iter()
            .any(|repo| repo.error.is_some())
    {
        bail!("token rotation requires a complete account scan");
    }
    let mut display = plans.clone();
    for plan in &mut display {
        plan.repository.root = format!(
            "https://github.com/{}/{}",
            plan.repository.github_owner.as_deref().unwrap_or_default(),
            plan.repository
                .github_repository
                .as_deref()
                .unwrap_or_default()
        );
    }
    if matches!(args.format, OutputFormat::Json) {
        let mut report = scan.report.clone();
        report.public_paths();
        let mut document = serde_json::to_value(report)?;
        document["plans"] = serde_json::to_value(&display)?;
        write_stdout(&format!("{}\n", serde_json::to_string_pretty(&document)?))?;
    } else {
        output_plans(&display, args.format)?;
    }
    if let Commands::Setup {
        execute,
        yes,
        no_browser,
        open_with,
        sign_out,
        browser,
        browser_executable,
        browser_import,
        browser_import_scope,
        browser_attach,
        browser_pref,
        browser_restriction,
        ..
    } = &args.command
    {
        if plans.is_empty() {
            if scan
                .report
                .repositories
                .iter()
                .any(|repo| repo.error.is_some())
            {
                eprintln!("{}", scan.report.render());
                bail!("some repositories could not be scanned");
            }
            if !matches!(args.format, OutputFormat::Json) {
                println!("No package findings require setup.");
            }
            return Ok(());
        }
        let mut browser_options = parse_browser_options(&BrowserArgs {
            channel: args.browser_channel.clone(),
            executable: browser_executable.clone(),
            import: browser_import
                .clone()
                .or_else(|| browser_attach.is_none().then(|| "auto".into())),
            import_scope: browser_import_scope.clone(),
            attach: browser_attach.clone(),
            preferences: browser_pref.clone(),
            restrictions: browser_restriction.clone(),
            profile_given: args.browser_profile.is_some(),
        })?;
        browser_options.keep_open = args.keep_browser_open;
        let profile = match &args.browser_profile {
            Some(profile) => std::path::absolute(profile)?,
            None => package_registry_manager::profile::default_browser_profile_for_channel(
                &browser_options.channel,
            )?,
        };
        if *execute {
            for repo in &mut scan.report.repositories {
                if repo.inspection.as_ref().is_some_and(|inspection| {
                    plans
                        .iter()
                        .any(|plan| plan.repository.root == inspection.repository.root)
                }) {
                    if let Err(error) = prepare(repo).await {
                        eprintln!("{}: {error:#}", repo.repository);
                        repo.status = Some(ScanStatus::Incomplete);
                        repo.error = Some(error.to_string());
                        let root = &repo
                            .inspection
                            .as_ref()
                            .expect("selected inspection")
                            .repository
                            .root;
                        plans.retain(|plan| &plan.repository.root != root);
                    }
                }
            }
            if plans.is_empty() {
                bail!("some repositories could not be prepared; see scan errors");
            }
            if args.rotate_token.is_some()
                && scan
                    .report
                    .repositories
                    .iter()
                    .any(|repo| repo.error.is_some())
            {
                bail!("token rotation requires a complete account scan");
            }
        }
        execute_plans_with_output(
            &plans,
            &ExecuteOptions {
                repository: scan.workspace.path(),
                browser: if open_with.is_some() {
                    *browser
                } else {
                    BrowserMode::Automated
                },
                browser_profile: &profile,
                browser_options: &browser_options,
                execute: *execute,
                yes: *yes,
                no_browser: *no_browser,
                open_with: open_with.as_deref(),
                keep_session: !*sign_out,
                delete_token_secrets: args.delete_token_secrets,
                verbose: args.verbose,
                secret_name: args.secret_name.as_deref(),
                quiet_browser: true,
                repository_batch: true,
                secret_repositories: Some(&secret_repositories(
                    &plans,
                    args.secret_name.as_deref(),
                    args.rotate_token
                        .as_deref()
                        .map(|secret| (secret, &rotation_consumers)),
                )?),
                endpoints,
                poll_interval: Duration::from_secs(5),
                wait_timeout: Duration::from_mins(20),
            },
            None,
            publisher.workflow.as_deref(),
            publisher.environment.as_deref(),
            true,
            matches!(args.format, OutputFormat::Json),
        )
        .await?;
    }
    if scan
        .report
        .repositories
        .iter()
        .any(|repo| repo.error.is_some())
    {
        eprintln!("{}", scan.report.render());
        bail!("some repositories could not be scanned");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotation_groups_include_unplanned_readers_and_use_the_explicit_secret() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/token-rotation");
        let mut inspection = package_registry_manager::inspect_repository(&root).unwrap();
        inspection.repository.github_owner = Some("acme".into());
        inspection.repository.github_repository = Some("start".into());
        let plans = build_plans_with(
            &inspection,
            &BTreeSet::from([Registry::CratesIo]),
            &PlanOptions {
                rotate_token: Some("PRIVATE_CARGO".into()),
                ..PlanOptions::default()
            },
        );
        let readers = BTreeSet::from(["acme/start".into(), "acme/consumer".into()]);
        let groups = secret_repositories(&plans, None, Some(("PRIVATE_CARGO", &readers))).unwrap();
        assert_eq!(
            groups["crates-io:PRIVATE_CARGO"],
            vec!["acme/consumer", "acme/start"]
        );
        assert!(!groups.contains_key("crates-io:CARGO_TOKEN"));
    }
}
