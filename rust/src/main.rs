use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::io::{self, Write};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use clap::{Args as ClapArgs, Subcommand, ValueEnum};
use lino_arguments::Parser;
use package_registry_manager::browser_catalogue::launch_channels;
use package_registry_manager::browser_options::{
    parse_browser_options, BrowserArgs, BrowserOptions,
};
use package_registry_manager::plan::{build_plans_with, PlanOptions};
use package_registry_manager::prerequisites::{
    probe_environment, render_prerequisites, BrowserDisplay, BrowserSummary,
};
use package_registry_manager::registry_state::{Endpoints, RegistryClient};
use package_registry_manager::setup::{execute_plans_with_output, BrowserMode, ExecuteOptions};
use package_registry_manager::sign_in_import::import_sources;
use package_registry_manager::{
    inspect_repository_with, InspectOptions, Inspection, Package, PlanMode, Registry, SetupPlan,
};
mod default_scope;
mod organization_cli;

fn browser_channel_help() -> String {
    format!(
        "Installed browser channel: {}.",
        launch_channels().join(", ")
    )
}

fn browser_import_help() -> String {
    format!(
        "Copy data from an installed profile (<browser>[:<profile>]): {}. default takes the system default browser, auto discovers registry cookies or usable saved logins.",
        import_sources().join(", ")
    )
}

#[derive(Parser, Debug)]
#[command(
    name = "package-registry-manager",
    version,
    about = "Inspect repositories and guide secure package-registry setup"
)]
#[allow(clippy::struct_excessive_bools)] // Independent CLI options.
struct Args {
    /// Inspect only this repository; otherwise prefer organization or user scope.
    #[arg(long, global = true)]
    repository: Vec<PathBuf>,

    /// Leave dedicated Chromium running so later commands can attach.
    #[arg(long, global = true)]
    keep_browser_open: bool,

    /// Read npm and crates.io publisher settings through the signed-in automation profile.
    #[arg(long, global = true, conflicts_with = "offline")]
    verify_publishers: bool,

    /// Scan all repositories of this organization through gh-manager.
    #[arg(long, global = true, conflicts_with_all = ["user", "repository", "bootstrap_ref"])]
    org: Option<String>,

    /// Scan all repositories of this user through gh-manager.
    #[arg(long, global = true, conflicts_with_all = ["org", "repository", "bootstrap_ref"])]
    user: Option<String>,

    /// Persist and resume completed account inspections in this directory.
    #[arg(long, global = true)]
    scan_checkpoint: Option<PathBuf>,

    /// Registry secret name; supports {REGISTRY}, {REPO}, {ORG}, and {OWNER}.
    #[arg(long, global = true)]
    secret_name: Option<String>,

    /// Explicitly rotate an existing crates.io secret while workflows still use it.
    #[arg(long, global = true)]
    rotate_token: Option<String>,
    /// Convert existing jobs to OIDC with token fallback and verify releases.
    #[arg(long, global = true)]
    migrate: bool,
    /// Delete unused token secrets and expiry only after verified OIDC publication.
    #[arg(long, global = true)]
    delete_token_secrets: bool,

    /// Inspect private crates.io token expiry in the browser during an account scan.
    #[arg(long, global = true, value_parser = clap::value_parser!(u16).range(0..=365))]
    token_expiry_days: Option<u16>,

    /// Bootstrap a pushed branch or pull-request head before merge.
    #[arg(long = "ref", global = true)]
    bootstrap_ref: Option<String>,

    #[arg(long, global = true, value_enum, default_value_t = OutputFormat::Text)]
    format: OutputFormat,

    /// Print commands and their output, and list the manifests inspection
    /// skipped. Disabled by default.
    #[arg(long, global = true)]
    verbose: bool,

    /// Do not look up packages on registries.
    #[arg(long, global = true)]
    offline: bool,

    #[command(flatten)]
    container: package_registry_manager::container_publish::ContainerOptions,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
#[allow(clippy::large_enum_variant)] // Parsed once per run; boxing would only add indirection.
enum Commands {
    /// Discover publishable package manifests without changing the repository.
    Inspect,
    /// Produce an ordered, machine-readable registry setup plan.
    Plan {
        /// Plan all packages (the default when no target is selected).
        #[arg(long)]
        all: bool,

        /// Restrict plans to one or more registries. May be repeated.
        #[arg(long, value_parser = parse_registry)]
        registry: Vec<Registry>,

        /// Also watch the release workflow and confirm that the next version has provenance.
        #[arg(long)]
        verify_release: bool,

        /// Plan only the packages with this name.
        #[arg(long)]
        package: Option<String>,

        /// Keep legacy container setup; crates.io: create, use, and revoke the first-publish token by hand
        /// instead of through the crates.io API.
        #[arg(long)]
        manual: bool,

        #[command(flatten)]
        publisher: PublisherArgs,
    },
    /// Bootstrap or attach trusted publishing for one package or the whole repository.
    Setup {
        #[arg(long, value_parser = parse_registry, required_unless_present = "all")]
        registry: Option<Registry>,

        /// Set up every publishable package in one browser session.
        #[arg(long, conflicts_with = "package")]
        all: bool,

        /// Select a package when a repository has multiple packages for a registry.
        #[arg(long)]
        package: Option<String>,

        /// Print the flow without running it. This is the default.
        #[arg(long, conflicts_with = "execute")]
        dry_run: bool,

        /// Run the flow and open a visible browser. Otherwise setup is a dry run.
        #[arg(long)]
        execute: bool,

        /// Also watch the release workflow and confirm that the next version has provenance.
        #[arg(long)]
        verify_release: bool,

        #[command(flatten)]
        publisher: PublisherArgs,

        /// Confirm publishing, secret changes, and form submission in advance.
        #[arg(long, requires = "execute")]
        yes: bool,

        /// Print the setup URL instead of starting a browser.
        #[arg(long, requires = "execute")]
        no_browser: bool,

        /// Open sign-in and approval pages in this application instead of the
        /// default browser, such as "Google Chrome" (macOS) or firefox.
        #[arg(long, value_name = "APP", conflicts_with = "no_browser")]
        open_with: Option<String>,

        /// Keep legacy container setup; crates.io: create, use, and revoke the first-publish token by hand
        /// instead of through the crates.io API.
        #[arg(long)]
        manual: bool,

        /// Sign out at the end of setup: npm logout for the npm session this
        /// run signed in, and removal of the crates.io sign-in it brought into
        /// the automated profile. Without it the next run reuses both
        /// sessions; npm ends its session token after two hours.
        #[arg(long)]
        sign_out: bool,

        /// Stay signed in after setup. This is the default; kept for scripts
        /// that pass it.
        #[arg(long, hide = true, conflicts_with = "sign_out")]
        keep_session: bool,

        #[arg(long, default_value = "chrome", help = browser_channel_help())]
        browser_channel: String,

        /// Installed browser executable to launch instead of the channel's.
        #[arg(long)]
        browser_executable: Option<PathBuf>,

        /// Open sign-in and approval pages in your default browser, or in the
        /// automated profile. npm approvals reuse the automated profile unless
        /// --open-with is set. Forms use the automated profile.
        #[arg(long, value_enum, default_value_t = BrowserMode::Default)]
        browser: BrowserMode,

        /// Dedicated automation profile, used to fill forms (default: per-user
        /// state directory); never point this at a normal browser profile.
        #[arg(long)]
        browser_profile: Option<PathBuf>,

        #[arg(long, value_name = "BROWSER[:PROFILE]|default|auto", help = browser_import_help())]
        browser_import: Option<String>,

        /// Import the whole profile, or only the registry's sign-in cookies
        /// (default: full for a named browser, domains otherwise).
        #[arg(long, value_name = "full|domains")]
        browser_import_scope: Option<String>,

        /// Fill forms in your own browser instead: snapshot[:<profile>]
        /// launches a temporary copy of your profile, extension drives your
        /// running browser through the Browser Commander extension.
        #[arg(long, value_name = "MODE")]
        browser_attach: Option<String>,

        #[arg(
            long,
            value_name = "KEY=VALUE",
            help = "Browser preference for the automated profile, such as intl.accept_languages=en; may be repeated."
        )]
        browser_pref: Vec<String>,

        /// Launch restriction or preset, such as no-extensions; may be repeated.
        #[arg(long, value_name = "NAME")]
        browser_restriction: Vec<String>,
    },
}

/// Overrides for the detected trusted publisher.
#[derive(Debug, Clone, ClapArgs)]
struct PublisherArgs {
    /// Trusted-publisher workflow file in .github/workflows, when detection
    /// finds several or the wrong one.
    #[arg(long, value_name = "FILE")]
    workflow: Option<String>,

    /// Propose missing publishing jobs in a draft PR; --workflow chooses its target.
    #[arg(long)]
    add_publish_job: bool,

    /// GitHub environment of the trusted publisher.
    #[arg(long, value_name = "NAME")]
    environment: Option<String>,
}

impl PublisherArgs {
    fn workflow(&self, repository: &std::path::Path) -> Result<Option<String>> {
        let Some(workflow) = &self.workflow else {
            return Ok(None);
        };
        let name = regex::Regex::new(r"^[A-Za-z0-9_.-]+\.ya?ml$").expect("valid expression");
        if !name.is_match(workflow) {
            bail!(
                "--workflow must be a workflow file name in .github/workflows, such as release.yml"
            );
        }
        if !self.add_publish_job
            && !repository
                .join(".github/workflows")
                .join(workflow)
                .is_file()
        {
            bail!("--workflow: .github/workflows/{workflow} does not exist");
        }
        Ok(Some(workflow.clone()))
    }

    fn environment(&self) -> Result<Option<String>> {
        match self.environment.as_deref().map(str::trim) {
            Some("") => bail!("--environment must not be empty"),
            environment => Ok(environment.map(str::to_owned)),
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum OutputFormat {
    Text,
    Json,
}

#[allow(clippy::future_not_send)]
async fn verify_publishers(
    inspection: &mut Inspection,
    browser: &BrowserOptions,
    profile: &std::path::Path,
    verbose: bool,
    registries: &[Registry],
    package: Option<&str>,
) -> Result<()> {
    if registries.is_empty() || registries.contains(&Registry::Npm) {
        package_registry_manager::setup::verify_npm_publishers(
            inspection, browser, profile, verbose, package,
        )
        .await;
    }
    if registries.is_empty() || registries.contains(&Registry::CratesIo) {
        package_registry_manager::crates_api::verify_inspection(
            inspection, browser, profile, verbose,
        )
        .await?;
    }
    Ok(())
}

impl Commands {
    fn verification_scope(&self) -> (&[Registry], Option<&str>) {
        match self {
            Self::Inspect => (&[], None),
            Self::Plan {
                registry, package, ..
            } => (registry, package.as_deref()),
            Self::Setup {
                registry, package, ..
            } => (registry.as_slice(), package.as_deref()),
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = Args::parse();
    if args.migrate
        && (args.rotate_token.is_some()
            || !matches!(
                args.command,
                Commands::Setup {
                    registry: Some(Registry::CratesIo | Registry::Npm | Registry::PyPi),
                    ..
                }
            ))
    {
        bail!("--migrate requires setup --registry crates-io, npm or pypi and cannot use --rotate-token");
    }
    if let Some(secret) = &args.rotate_token {
        if !matches!(
            args.command,
            Commands::Setup {
                registry: Some(Registry::CratesIo),
                ..
            }
        ) {
            bail!("--rotate-token requires setup --registry crates-io");
        }
        let resolved = package_registry_manager::ci_credential_cycle::secret_name(
            secret,
            Registry::CratesIo,
            "owner/repo",
        )?;
        if resolved != *secret {
            bail!("--rotate-token requires a literal secret name");
        }
        args.secret_name = Some(secret.clone());
    }
    if args.scan_checkpoint.is_some()
        && (!matches!(args.command, Commands::Inspect)
            || (args.org.is_none() && args.user.is_none()))
    {
        bail!("--scan-checkpoint requires inspect with --org or --user");
    }
    if args.token_expiry_days.is_some()
        && (args.offline || (args.org.is_none() && args.user.is_none()))
    {
        bail!("--token-expiry-days requires an online account scan");
    }
    if args.repository.is_empty()
        && args.bootstrap_ref.is_none()
        && args.org.is_none()
        && args.user.is_none()
        && !args.offline
    {
        (args.org, args.user) = default_scope::resolve().await;
    }
    if args.org.is_some() || args.user.is_some() {
        return Box::pin(organization_cli::run(&args)).await;
    }
    let batch = args.repository.len() > 1;
    if batch
        && (!matches!(args.command, Commands::Setup { all: true, .. })
            || args.bootstrap_ref.is_some())
    {
        bail!("Repeat --repository with setup --all and no --ref");
    }
    let repository = args
        .repository
        .first()
        .cloned()
        .unwrap_or_else(|| PathBuf::from("."));
    let endpoints = Endpoints::from_env();
    let inspect_options = InspectOptions {
        include_skipped: args.verbose,
    };
    let bootstrap_ref = args
        .bootstrap_ref
        .as_deref()
        .map(package_registry_manager::bootstrap_reference::bootstrap_ref)
        .transpose()?;
    let discovered = if let Some(reference) = &bootstrap_ref {
        package_registry_manager::bootstrap_reference::inspect_reference(
            &repository,
            reference,
            inspect_options,
        )?
    } else {
        inspect_repository_with(&repository, inspect_options)?
    };
    let mut inspection = if args.offline {
        discovered
    } else {
        RegistryClient::new(endpoints.clone(), args.verbose)
            .probe_registry_state(&discovered)
            .await
    };
    if args.verify_publishers && !matches!(args.command, Commands::Setup { .. }) {
        let profile =
            package_registry_manager::profile::default_browser_profile_for_channel("chrome")?;
        let (registries, package) = args.command.verification_scope();
        verify_publishers(
            &mut inspection,
            &BrowserOptions {
                keep_open: args.keep_browser_open,
                ..BrowserOptions::default()
            },
            &profile,
            args.verbose,
            registries,
            package,
        )
        .await?;
    }
    let selected = match &args.command {
        Commands::Inspect => return output_inspection(&inspection, args.format),
        Commands::Plan { registry, .. } => registry.iter().copied().collect::<BTreeSet<_>>(),
        Commands::Setup { registry, .. } => registry.iter().copied().collect::<BTreeSet<_>>(),
    };
    let environment = probe_environment(
        args.offline,
        args.verbose,
        inspection.packages.iter().any(|package| {
            package.registry == Registry::Npm
                && package.publishable
                && (selected.is_empty() || selected.contains(&Registry::Npm))
        }),
        &endpoints,
    )
    .await;
    let python = if inspection.packages.iter().any(|package| {
        package.registry == Registry::PyPi
            && package.publishable
            && (selected.is_empty() || selected.contains(&Registry::PyPi))
    }) {
        Some(package_registry_manager::python::probe_python(args.verbose).await)
    } else {
        None
    };
    match args.command {
        Commands::Inspect => Ok(()),
        Commands::Plan {
            verify_release,
            package,
            manual,
            publisher,
            ..
        } => {
            let options = PlanOptions {
                container: {
                    let mut container = args.container.clone();
                    container.docker_available = (container.path == "auto"
                        || container.path.is_empty())
                        && inspection.packages.iter().any(|package| {
                            package.registry == Registry::DockerHub
                                && (selected.is_empty() || selected.contains(&Registry::DockerHub))
                        })
                        && package_registry_manager::container_publish::probe_docker().await;
                    container
                },
                migrate: false,
                delete_token_secrets: args.delete_token_secrets,
                rotate_token: None,
                bootstrap_ref: bootstrap_ref.clone(),
                python,
                add_publish_job: publisher.add_publish_job,
                verify_release,
                workflow: publisher.workflow(&repository)?,
                publisher_environment: publisher.environment()?,
                endpoints,
                environment: Some(environment),
                browser: BrowserDisplay {
                    mode: BrowserSummary::Default,
                    channel: "chrome".to_owned(),
                    ..BrowserDisplay::default()
                },
                manual,
            };
            let plans = filter_plans(
                build_plans_with(&inspection, &selected, &options),
                package.as_deref(),
            )?;
            output_plans(&plans, args.format)
        }
        Commands::Setup {
            registry,
            all,
            package,
            dry_run: _,
            execute,
            verify_release,
            publisher,
            yes,
            no_browser,
            open_with,
            manual,
            sign_out,
            keep_session: _,
            browser,
            browser_channel,
            browser_executable,
            browser_profile,
            browser_import,
            browser_import_scope,
            browser_attach,
            browser_pref,
            browser_restriction,
        } => {
            let open_with = open_with.map(|app| app.trim().to_owned());
            if open_with.as_deref().is_some_and(str::is_empty) {
                bail!("--open-with must not be empty");
            }
            let mut browser_options = parse_browser_options(&BrowserArgs {
                channel: browser_channel,
                executable: browser_executable,
                import: browser_import,
                import_scope: browser_import_scope,
                attach: browser_attach,
                preferences: browser_pref,
                restrictions: browser_restriction,
                profile_given: browser_profile.is_some(),
            })?;
            // Only a run that may start the automated browser needs the profile.
            browser_options.keep_open = args.keep_browser_open;
            let profile = match browser_profile {
                Some(profile) => std::path::absolute(profile)?,
                None if args.verify_publishers || execute || browser == BrowserMode::Automated => {
                    package_registry_manager::profile::default_browser_profile_for_channel(
                        &browser_options.channel,
                    )?
                }
                None => PathBuf::new(),
            };
            let options = PlanOptions {
                container: {
                    let mut container = args.container.clone();
                    container.docker_available = (container.path == "auto"
                        || container.path.is_empty())
                        && inspection.packages.iter().any(|package| {
                            package.registry == Registry::DockerHub
                                && (selected.is_empty() || selected.contains(&Registry::DockerHub))
                        })
                        && package_registry_manager::container_publish::probe_docker().await;
                    container
                },
                migrate: args.migrate,
                delete_token_secrets: args.delete_token_secrets,
                rotate_token: args.rotate_token.clone(),
                bootstrap_ref: bootstrap_ref.clone(),
                python,
                add_publish_job: publisher.add_publish_job,
                verify_release,
                workflow: publisher.workflow(&repository)?,
                publisher_environment: publisher.environment()?,
                endpoints,
                environment: Some(environment),
                browser: browser_display(no_browser, browser, &browser_options, &profile),
                manual,
            };
            if args.verify_publishers && !no_browser {
                verify_publishers(
                    &mut inspection,
                    &browser_options,
                    &profile,
                    args.verbose,
                    registry.as_slice(),
                    package.as_deref(),
                )
                .await?;
            }
            let mut plans = build_plans_with(&inspection, &selected, &options);
            for root in args.repository.iter().skip(1) {
                let mut local = inspect_repository_with(
                    root,
                    InspectOptions {
                        include_skipped: args.verbose,
                    },
                )?;
                if !args.offline {
                    local = RegistryClient::new(options.endpoints.clone(), args.verbose)
                        .probe_registry_state(&local)
                        .await;
                }
                if args.verify_publishers && !no_browser {
                    verify_publishers(
                        &mut local,
                        &browser_options,
                        &profile,
                        args.verbose,
                        registry.as_slice(),
                        package.as_deref(),
                    )
                    .await?;
                }
                let mut extra = options.clone();
                extra.workflow = publisher.workflow(root)?;
                plans.extend(build_plans_with(&local, &selected, &extra));
            }
            let selected_plans = if all || (args.migrate && package.is_none()) {
                plans
                    .into_iter()
                    .filter(|plan| plan.package.publishable)
                    .collect::<Vec<_>>()
            } else {
                vec![select_plan(&plans, package.as_deref())?.clone()]
            };
            output_plans(&selected_plans, args.format)?;
            execute_plans_with_output(
                &selected_plans,
                &ExecuteOptions {
                    repository: &repository,
                    browser,
                    browser_profile: &profile,
                    browser_options: &browser_options,
                    execute,
                    yes,
                    no_browser,
                    open_with: open_with.as_deref(),
                    keep_session: !sign_out,
                    delete_token_secrets: args.delete_token_secrets,
                    verbose: args.verbose,
                    secret_name: args.secret_name.as_deref(),
                    repository_batch: batch,
                    secret_repositories: None,
                    quiet_browser: selected_plans
                        .iter()
                        .any(|plan| plan.credential_policy.mode == "token"),
                    endpoints: options.endpoints.clone(),
                    poll_interval: Duration::from_secs(5),
                    wait_timeout: Duration::from_mins(20),
                },
                Some(&inspection),
                options.workflow.as_deref(),
                options.publisher_environment.as_deref(),
                all || args.migrate,
                matches!(args.format, OutputFormat::Json),
            )
            .await
        }
    }
}

fn browser_display(
    no_browser: bool,
    browser: BrowserMode,
    options: &BrowserOptions,
    profile: &std::path::Path,
) -> BrowserDisplay {
    if no_browser {
        return BrowserDisplay {
            mode: BrowserSummary::None,
            ..BrowserDisplay::default()
        };
    }
    let automated = browser == BrowserMode::Automated;
    BrowserDisplay {
        mode: if automated {
            BrowserSummary::Automated
        } else {
            BrowserSummary::Default
        },
        channel: options.channel.clone(),
        profile: (automated && options.attach.is_none()).then(|| profile.display().to_string()),
        import: options.import.clone(),
        attach: options.attach.clone(),
    }
}

fn parse_registry(value: &str) -> Result<Registry, String> {
    value
        .parse()
        .map_err(|error: anyhow::Error| error.to_string())
}

/// Keep the plans of `package`, or every plan without one.
fn filter_plans(plans: Vec<SetupPlan>, package: Option<&str>) -> Result<Vec<SetupPlan>> {
    if plans.is_empty() {
        bail!("no matching package manifests were found");
    }
    let Some(package) = package else {
        return Ok(plans);
    };
    let named: Vec<SetupPlan> = plans
        .into_iter()
        .filter(|plan| plan.package.name == package)
        .collect();
    if named.is_empty() {
        bail!("package '{package}' was not found");
    }
    Ok(named)
}

fn select_plan<'a>(plans: &'a [SetupPlan], package: Option<&str>) -> Result<&'a SetupPlan> {
    if let Some(package) = package {
        return plans
            .iter()
            .find(|plan| plan.package.name == package)
            .with_context(|| format!("package '{package}' was not found for this registry"));
    }
    if plans.is_empty() {
        bail!("no matching package manifests were found");
    }
    let publishable: Vec<&SetupPlan> = plans
        .iter()
        .filter(|plan| plan.package.publishable)
        .collect();
    let candidates: Vec<&SetupPlan> = if publishable.is_empty() {
        plans.iter().collect()
    } else {
        publishable
    };
    match candidates.as_slice() {
        [plan] => Ok(plan),
        _ => bail!("multiple packages use this registry; select one with --package <name>"),
    }
}

fn output_inspection(inspection: &Inspection, format: OutputFormat) -> Result<()> {
    match format {
        OutputFormat::Json => {
            write_stdout(&format!("{}\n", serde_json::to_string_pretty(inspection)?))?;
        }
        OutputFormat::Text => {
            let mut output = format!("Repository: {}\n", inspection.repository.root);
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

fn output_plans(plans: &[SetupPlan], format: OutputFormat) -> Result<()> {
    match format {
        OutputFormat::Json => {
            write_stdout(&format!("{}\n", serde_json::to_string_pretty(plans)?))?;
        }
        OutputFormat::Text => {
            let mut output = String::new();
            for plan in plans {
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
                    if step.id == "publish-container" {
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

fn write_stdout(output: &str) -> io::Result<()> {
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
