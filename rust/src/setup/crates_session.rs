//! The crates.io API steps of a setup session (#26) and the automated
//! browser they drive, with the scoped sign-in import.

use std::collections::BTreeMap;

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};

use super::{is_yes, prompt, Session};
use crate::automation::Automation;
use crate::browser_options::{BrowserOptions, ImportScope, ImportSource};
use crate::crates_api::{
    attach_with_session, crate_version, first_publish, first_publish_question, read_session,
    sign_in, CratesHost, CRATES_IO_URL, SIGN_IN_TIMEOUT,
};
use crate::default_browser::detect_default_browser;
use crate::model::{Registry, SetupStep};
use crate::session_lock::ConsoleLock;
use crate::sign_in_import::{
    choose_sign_in_source, default_sources, default_unreadable, find_saved_login_sources,
    find_sign_in_sources, sign_in_domains, source_id, InstalledBrowsers, IMPORT_CHOICES,
};
use crate::sign_in_strategy::SignIn;
use crate::tokens::TokenState;
use std::time::Duration;

/// The setup session as the crates.io API flow sees it, for one step.
struct PublishHost<'s, 'a> {
    session: &'s mut Session<'a>,
    step: &'s SetupStep,
    lock: ConsoleLock,
    sign_in: SignIn,
}

impl<'s, 'a> PublishHost<'s, 'a> {
    fn new(session: &'s mut Session<'a>, step: &'s SetupStep) -> Self {
        Self {
            session,
            step,
            lock: ConsoleLock::default(),
            sign_in: SignIn::default(),
        }
    }
}

#[allow(clippy::future_not_send)] // Browser Commander's native CDP adapter is intentionally !Sync.
impl CratesHost for PublishHost<'_, '_> {
    fn verbose(&self) -> bool {
        self.session.options.verbose
    }

    async fn evaluate(&mut self, script: &str) -> Result<Value> {
        let response = self.session.automated().await?.evaluate(script).await?;
        if response["status"] == 401 || response["status"] == 403 {
            self.session.toggle("crates-verified", false);
        }
        Ok(response)
    }

    async fn goto(&mut self, url: &str) -> Result<()> {
        if self
            .session
            .automated()
            .await?
            .ensure_registry(url)
            .await
            .is_err()
        {
            let browser = self.session.launch_browser().await?;
            self.session.connect(&browser).await?;
            self.session.automated().await?.ensure_registry(url).await?;
        }
        Ok(())
    }

    async fn advance_sign_in(&mut self) -> Duration {
        let Some(browser) = self.session.browser.as_ref() else {
            return Duration::ZERO;
        };
        let paused = self.lock.wait(browser.focus()).await;
        self.sign_in.pause(paused);
        self.sign_in.advance(browser, Registry::CratesIo, "").await;
        paused
    }

    async fn publish(&mut self, env: &BTreeMap<String, String>) -> Result<i32> {
        let step = self.step;
        let result = self.session.run_process_with(step, true, env).await?;
        Ok(result.code)
    }

    async fn wait_for_registry(&mut self) -> Result<()> {
        self.session.wait(self.step).await
    }

    async fn token_call(
        &mut self,
        method: &str,
        path: &str,
        token: &str,
        body: Option<&Value>,
    ) -> (u16, Value) {
        let Some(base) = self.session.options.endpoints.base(Registry::CratesIo) else {
            return (
                0,
                json!({ "errors": [{ "detail": "no crates.io API URL" }] }),
            );
        };
        let url = format!("{base}{path}");
        self.session
            .client
            .token_call(method, &url, token, body)
            .await
    }

    async fn token_state(&mut self, token: &str) -> Option<TokenState> {
        let base = self.session.options.endpoints.base(Registry::CratesIo)?;
        self.session.client.crates_token_state(&base, token).await
    }
}

#[allow(clippy::future_not_send)] // Browser Commander's native CDP adapter is intentionally !Sync.
impl Session<'_> {
    /// Runs a crates.io API step: `crates-sign-in`, `first-publish`,
    /// `attach-trusted-publisher`, or the cleanup step `crates-sign-out`.
    pub(super) async fn api_step(&mut self, step: &SetupStep) -> Result<()> {
        if self.options.no_browser {
            bail!(
                "the crates.io API steps drive the automated browser; drop --no-browser, or pass --manual for the manual checklist"
            );
        }
        if self.browser.is_none() {
            self.browser_headless = !self.options.browser_options.keep_open
                && self.options.browser_options.attach
                    != Some(crate::browser_options::AttachMode::Extension);
        }
        let plan = self.plan;
        let crate_name = plan.package.name.as_str();
        let domains = sign_in_domains(plan.registry);
        match step.id.as_str() {
            "crates-sign-in" => {
                let mut host = PublishHost::new(self, step);
                if host.session.holds("crates-verified")
                    && host
                        .session
                        .automated()
                        .await?
                        .evaluate("location.origin")
                        .await
                        .is_ok_and(|v| v == "https://crates.io")
                {
                    return Ok(());
                }
                host.goto(CRATES_IO_URL).await?;
                let saved = read_session(&mut host).await?;
                if saved.signed_in && saved.email_verified {
                    self.toggle("crates-verified", true);
                    return Ok(());
                }
                self.visible_automated().await?;
                if !saved.signed_in {
                    // Whether imported or signed in by hand, the sign-in is this run's.
                    self.conditions.insert("crates-signed-in");
                    self.offer_sign_in_import(domains).await?;
                }
                self.automated().await?.focus().await;
                let interval = self.options.poll_interval;
                let mut host = PublishHost::new(self, step);
                sign_in(&mut host, interval, SIGN_IN_TIMEOUT).await?;
                self.toggle("crates-verified", true);
                println!("Using your crates.io session to register trusted publishers; no action needed while API requests run.");
            }
            "first-publish" => {
                let version = crate_version(&self.cwd(step));
                let publisher = plan.oidc_publisher.as_ref();
                if step.confirm
                    && !self.options.yes
                    && !is_yes(&prompt(&first_publish_question(
                        crate_name,
                        version.as_deref(),
                        publisher,
                    ))?)
                {
                    bail!("the first publish was declined; no token was created and nothing was published");
                }
                let mut host = PublishHost::new(self, step);
                if first_publish(
                    &mut host,
                    crate_name,
                    publisher,
                    time::OffsetDateTime::now_utc(),
                )
                .await?
                {
                    self.conditions.remove("trust-missing");
                }
            }
            "attach-trusted-publisher" => {
                let Some(publisher) = &plan.oidc_publisher else {
                    println!(
                        "  No GitHub repository or release workflow is known, so the trusted publisher is configured in the form."
                    );
                    self.conditions.insert("trust-api-failed");
                    return Ok(());
                };
                let mut host = PublishHost::new(self, step);
                if attach_with_session(&mut host, crate_name, publisher).await? {
                    self.conditions.remove("trust-missing");
                } else {
                    self.conditions.insert("trust-api-failed");
                }
            }
            "crates-sign-out" => {
                let names = domains.join(" / ");
                if self.options.keep_session {
                    println!(
                        "Keeping the {names} sign-in in the automated profile; the next run reuses it. No token is kept."
                    );
                } else if self.automated().await?.clear_cookies(domains).await? {
                    println!("  Removed the {names} sign-in cookies from the automated profile.");
                }
            }
            other => bail!("no crates.io API step {other}"),
        }
        Ok(())
    }

    /// The automated browser, launched once. `--browser-import default|auto`
    /// is resolved to an installed browser first, except for crates.io, whose
    /// sign-in step offers the import once it knows a sign-in is missing.
    pub(super) async fn automated(&mut self) -> Result<&mut Automation> {
        if self.browser.is_none() {
            let browser = self.launch_browser().await?;
            self.connect(&browser).await?;
        }
        self.browser
            .as_mut()
            .ok_or_else(|| anyhow!("the automated browser is not connected"))
    }

    pub(super) async fn visible_automated(&mut self) -> Result<&mut Automation> {
        if self.browser_headless {
            if let Some(previous) = self.browser.take() {
                previous.close().await;
            }
            self.browser_headless = false;
        }
        self.automated().await
    }

    pub(super) async fn connect(&mut self, browser: &BrowserOptions) -> Result<()> {
        if let Some(previous) = self.browser.take() {
            previous.close().await;
        }
        self.toggle("crates-verified", false);
        let mut domains = self.domains.clone();
        if self.plan.registry == Registry::CratesIo {
            domains.sort_by_key(|domain| *domain != "crates.io");
        }
        self.browser = Some(
            Automation::connect_with_visibility(
                browser,
                self.imported_profiles
                    .last()
                    .map_or(self.options.browser_profile, tempfile::TempDir::path),
                self.options.verbose && !self.options.quiet_browser,
                &domains,
                self.browser_headless,
            )
            .await?,
        );
        if matches!(self.browser, Some(Automation::Attached(_))) {
            self.browser_headless = false;
        }
        Ok(())
    }

    pub(super) async fn launch_browser(&self) -> Result<BrowserOptions> {
        self.launch_browser_with(self.options.browser_options).await
    }

    pub(super) async fn launch_browser_with(
        &self,
        browser: &BrowserOptions,
    ) -> Result<BrowserOptions> {
        if browser.keep_open && self.plan.registry == Registry::CratesIo {
            return Ok(BrowserOptions {
                import: None,
                ..browser.clone()
            });
        }
        let Some(choice) = browser
            .import
            .as_ref()
            .map(|source| source.browser.as_str())
            .filter(|choice| IMPORT_CHOICES.contains(choice))
        else {
            return Ok(browser.clone());
        };
        let mut resolved = browser.clone();
        resolved.import = None;
        if matches!(self.plan.registry, Registry::CratesIo | Registry::NuGet) {
            return Ok(resolved);
        }
        let domains = self.domains.clone();
        let preferred = self.default_source().await;
        resolved.import = if choice == "default" {
            Some(ImportSource {
                browser: preferred
                    .ok_or_else(|| anyhow!(default_unreadable()))?
                    .to_owned(),
                profile: None,
            })
        } else {
            let mut sources = find_sign_in_sources(
                &InstalledBrowsers,
                &domains,
                preferred,
                self.options.verbose,
            );
            if sources.is_empty() {
                sources = self.saved_login_sources(browser, &domains, preferred);
                if !sources.is_empty() {
                    resolved.import_scope = ImportScope::SavedLogins;
                }
            }
            sources.into_iter().next().map(|source| ImportSource {
                browser: source.browser,
                profile: source.profile,
            })
        };
        if resolved.import.is_none() {
            let names = if domains.is_empty() {
                "this registry".to_owned()
            } else {
                domains.join(", ")
            };
            eprintln!(
                "warning: no installed browser holds a sign-in for {names}; the automated profile starts without one"
            );
        }
        Ok(resolved)
    }

    async fn default_source(&self) -> Option<&'static str> {
        detect_default_browser(self.options.verbose)
            .await
            .and_then(source_id)
    }

    /// Offers, once, to import the sign-in for `domains` from an installed
    /// browser into the automated profile, then relaunches it with the
    /// import. Only a dedicated profile is offered the import, and only
    /// without a named `--browser-import`, which already migrated at launch.
    /// Returns whether the sign-in was imported.
    async fn offer_sign_in_import(&mut self, domains: &[&str]) -> Result<bool> {
        let browser = self.options.browser_options;
        let choice = browser
            .import
            .as_ref()
            .map(|source| source.browser.as_str());
        if let (Some(Automation::Attached(slot)), Some(source)) = (&self.browser, &browser.import) {
            if !IMPORT_CHOICES.contains(&source.browser.as_str()) {
                return slot.import_cookies(source.clone(), domains).await;
            }
        }
        if browser.attach.is_some()
            || choice.is_some_and(|choice| !IMPORT_CHOICES.contains(&choice))
        {
            return Ok(false);
        }
        let preferred = self.default_source().await;
        let mut sources = if choice == Some("default") {
            default_sources(preferred, domains)
        } else {
            find_sign_in_sources(&InstalledBrowsers, domains, preferred, self.options.verbose)
        };
        let saved = sources.is_empty();
        if saved && matches!(self.browser, Some(Automation::Attached(_))) {
            return Ok(false);
        }
        if saved {
            sources = self.saved_login_sources(browser, domains, preferred);
        }
        let Some(source) = choose_sign_in_source(sources, domains, prompt, choice.is_some())?
        else {
            return Ok(false);
        };
        if let Some(Automation::Attached(slot)) = &self.browser {
            return slot
                .import_cookies(
                    ImportSource {
                        browser: source.browser,
                        profile: source.profile,
                    },
                    domains,
                )
                .await;
        }
        let mut imported = browser.clone();
        if saved {
            imported.import_scope = ImportScope::SavedLogins;
        }
        imported.import = Some(ImportSource {
            browser: source.browser,
            profile: source.profile,
        });
        self.connect(&imported).await?;
        eprintln!(
            "  Imported the {} sign-in from {}.",
            domains.join(" / "),
            source.label
        );
        Ok(true)
    }

    fn saved_login_sources(
        &self,
        browser: &BrowserOptions,
        domains: &[&str],
        preferred: Option<&str>,
    ) -> Vec<crate::sign_in_import::SignInSource> {
        if browser_commander::find_browser_source(&browser.channel)
            .is_some_and(|source| source.control_protocol.as_deref() == Some("bidi"))
        {
            eprintln!("Saved-password migration into Firefox is unavailable in Browser Commander; use --browser-channel chrome for saved-login autofill, or sign in in Firefox.");
            return Vec::new();
        }
        find_saved_login_sources(&InstalledBrowsers, domains, preferred, self.options.verbose)
    }
}
