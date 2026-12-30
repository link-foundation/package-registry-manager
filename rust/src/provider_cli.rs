//! Explicit account and Conan operations are separate from normal release setup.
use super::{write_stdout, Args, Commands, Inspection, Registry};
use anyhow::{bail, Result};
use package_registry_manager::{provider_driver, repository_identity::repository_slug};
use serde_json::json;

#[derive(Debug, clap::Args)]
#[allow(clippy::struct_excessive_bools)]
pub struct Options {
    /// Inspect or resume the selected provider account.
    #[arg(long, conflicts_with_all=["audit_provider","publish_conan","all"])]
    onboard: bool,
    /// Allow registration with approved identity fields.
    #[arg(long)]
    register: bool,
    /// Opaque reference printed by a previous account selection.
    #[arg(long)]
    account: Option<String>,
    /// Resume a masked GitHub account choice.
    #[arg(long)]
    github_account: Option<String>,
    /// Compare or apply an external `PRM_JFROG_PLAN` on both services.
    #[arg(long, conflicts_with_all=["onboard","audit_provider","publish_conan","all"])]
    jfrog: bool,
    /// Verify or provision a named Conan Audit provider.
    #[arg(long, conflicts_with_all=["publish_conan","all"])]
    audit_provider: Option<String>,
    /// Replace an existing Audit secret with an activated provider token.
    #[arg(long, requires = "audit_provider")]
    replace_audit: bool,
    /// Open the official recovery form to obtain a new activation email.
    #[arg(long, requires = "audit_provider")]
    recover_audit: bool,
    /// Build and test a recipe, publish missing binaries and verify a clean install.
    #[arg(long, conflicts_with = "all")]
    publish_conan: bool,
    /// Configure missing workflow credentials for the selected remote.
    #[arg(long, requires = "publish_conan")]
    configure_conan: bool,
    #[arg(long, requires = "publish_conan")]
    conan_remote: Option<String>,
    /// Prepared upstream recipe contribution branch.
    #[arg(long, requires = "publish_conan")]
    conan_contribution: Option<String>,
}

impl Options {
    pub(super) const fn selected(&self) -> bool {
        self.jfrog || self.onboard || self.audit_provider.is_some() || self.publish_conan
    }
}

pub fn validate(args: &Args) -> Result<()> {
    if let Commands::Setup {
        provider: p,
        registry,
        execute,
        yes,
        verify_release,
        recover_release,
        publisher_only,
        ..
    } = &args.command
    {
        if !p.selected() && (p.register || p.account.is_some() || p.github_account.is_some())
            || p.audit_provider.as_ref().is_some_and(|name| {
                name.is_empty()
                    || !name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            })
        {
            bail!("Missing or invalid provider operation");
        }
        if p.selected()
            && ((registry.is_none()
                || !p.jfrog && !p.onboard && *registry != Some(Registry::Conan))
                || args.repository.len() > 1
                || args.org.is_some()
                || args.user.is_some()
                || args.migrate
                || args.bootstrap_ref.is_some()
                || args.rotate_token.is_some()
                || recover_release.is_some()
                || *verify_release
                || *publisher_only
                || *execute && (args.offline || !*yes))
        {
            bail!("Select one provider operation on a single checkout. Execution requires online --execute --yes");
        }
    }
    Ok(())
}

pub async fn setup(args: &Args, inspection: &Inspection) -> Result<bool> {
    let Commands::Setup {
        provider: p,
        registry: Some(registry),
        execute,
        no_browser,
        package,
        publisher,
        all,
        ..
    } = &args.command
    else {
        return Ok(false);
    };
    let packages: Vec<_> = inspection
        .packages
        .iter()
        .filter(|item| {
            item.registry == *registry && package.as_ref().is_none_or(|s| s == &item.name)
        })
        .collect();
    if !p.selected()
        && (*registry != Registry::Conan
            || *all
            || package.is_some()
            || packages.iter().any(|item| item.publishable))
    {
        return Ok(false);
    }
    let online = (*execute || (p.jfrog && !args.offline)) && p.selected();
    let input = json!({
        "operation":"setup","root":std::path::absolute(&inspection.repository.root)?,"slug":repository_slug(&inspection.repository),
        "registry":registry,"packages":packages,"onboarding":p.onboard,"register":p.register,"choice":p.account,"githubAccount":p.github_account,
        "auditProvider":p.audit_provider,"replace":p.replace_audit,"recover":p.recover_audit,"publish":p.publish_conan,"remote":p.conan_remote,
        "configure":p.configure_conan,"contribution":p.conan_contribution,"jfrog":p.jfrog,"offline":args.offline,"execute":*execute && online,"noBrowser":no_browser,
        "channel":args.browser_channel,"environment":publisher.environment()?
    });
    let mut result = provider_driver::run(input, online).await?;
    if !p.selected() && *execute {
        result["ok"] = json!(false);
        result["reason"] = json!("select-audit-provider");
    }
    write_stdout(&format!("{}\n", serde_json::to_string_pretty(&result)?))?;
    if result["ok"] != true {
        bail!("Provider operation incomplete");
    }
    Ok(true)
}
