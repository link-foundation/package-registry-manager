//! The browser that fills forms: the dedicated profile by default, a
//! temporary snapshot of the user's own profile, or the user's running browser
//! through the Browser Commander extension.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use browser_commander::browser::migration::MigrationSource;
use browser_commander::browser::real_browser::{
    launch_real_browser, RealBrowserLaunchResult, RealBrowserOptions,
};
use browser_commander::browser::system_browser::assert_dedicated_user_data_dir;
use browser_commander::{
    find_browser_source, launch_snapshot, write_extension_directory, EngineAdapter, EngineType,
    ExtensionRelay, RelayOptions, RelaySession, SnapshotLaunchResult, SnapshotOptions,
};
use serde_json::{json, Value};

use crate::browser_options::{snapshot_browser, AttachMode, BrowserOptions, ImportScope};
use crate::profile::{default_browser_profile, ensure_profile_ignored};
use crate::sign_in_import::IMPORT_CHOICES;

mod browser_cdp;

use browser_cdp::AttachedBrowser;

/// How long `--browser-attach extension` waits for the extension to connect.
pub const EXTENSION_TIMEOUT: Duration = Duration::from_secs(300);

/// Where the companion extension is written for Chrome's "Load unpacked".
pub fn relay_extension_directory() -> Result<PathBuf> {
    let profile = default_browser_profile()?;
    Ok(profile.parent().map_or_else(
        || PathBuf::from("relay-extension"),
        |state| state.join("relay-extension"),
    ))
}

/// The `launch_real_browser` options for the automated browser.
///
/// The dedicated profile is used by default, optionally seeded from a real
/// profile. A snapshot launch leaves the profile to [`snapshot_options`]. With the `domains`
/// import scope only the cookies of `domains`, the registry's sign-in
/// domains, are imported.
#[must_use]
pub fn launch_options(
    browser: &BrowserOptions,
    profile: &Path,
    verbose: bool,
    domains: &[&str],
) -> RealBrowserOptions {
    let engine = if find_browser_source(&browser.channel)
        .is_some_and(|source| source.control_protocol.as_deref() == Some("cdp"))
    {
        EngineType::Chromiumoxide
    } else {
        EngineType::Fantoccini
    };
    let mut options = RealBrowserOptions {
        engine,
        ..RealBrowserOptions::default()
    }
    .channel(&browser.channel)
    .headless(false)
    .verbose(verbose)
    .restrictions(browser.restrictions.iter().cloned());
    if let Some(executable) = &browser.executable {
        options = options.executable_path(executable);
    }
    options.preferences.clone_from(&browser.preferences);
    if browser.attach.is_some()
        || browser_commander::browser::safari::is_safari_channel(&browser.channel)
    {
        return options;
    }
    options = options.user_data_dir(profile);
    // `default` and `auto` are resolved to an installed browser before launch.
    if let Some(source) = browser
        .import
        .as_ref()
        .filter(|source| !IMPORT_CHOICES.contains(&source.browser.as_str()))
        .filter(|_| browser.import_scope == ImportScope::Full || !domains.is_empty())
    {
        let mut migration = MigrationSource::new(&source.browser);
        if let Some(name) = &source.profile {
            migration = migration.profile(name);
        }
        options = options.migrate_from(migration);
        if browser.import_scope != ImportScope::Full {
            options = options
                .migrate_include(vec!["cookies"])
                .migrate_domains(domains.iter().copied());
        }
    }
    options
}

/// Launch options for crates.io API work using the saved dedicated profile.
#[must_use]
pub fn quiet_launch_options(
    browser: &BrowserOptions,
    profile: &Path,
    verbose: bool,
    domains: &[&str],
) -> RealBrowserOptions {
    launch_options(browser, profile, verbose, domains).headless(true)
}

/// The storage state that deletes every cookie of `domains` or their
/// subdomains: the same cookies, empty and expired long ago.
#[must_use]
pub fn expired_cookies(state: &Value, domains: &[&str]) -> Value {
    let cookies: Vec<Value> = state["cookies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|cookie| {
            cookie_domain_matches(cookie["domain"].as_str().unwrap_or_default(), domains)
        })
        .map(|cookie| {
            let mut expired = cookie.clone();
            expired["value"] = json!("");
            expired["expires"] = json!(1.0);
            expired
        })
        .collect();
    json!({ "cookies": cookies, "origins": [] })
}

fn cookie_domain_matches(host: &str, domains: &[&str]) -> bool {
    let host = host.strip_prefix('.').unwrap_or(host);
    domains.iter().any(|domain| {
        host == *domain
            || host
                .strip_suffix(domain)
                .is_some_and(|prefix| prefix.ends_with('.'))
    })
}

/// The profile `--browser-attach snapshot` copies, if requested.
#[must_use]
pub fn snapshot_options(browser: &BrowserOptions) -> Option<SnapshotOptions> {
    match &browser.attach {
        Some(AttachMode::Snapshot { profile }) => Some(SnapshotOptions {
            browser: snapshot_browser(&browser.channel).to_owned(),
            profile: profile.clone().unwrap_or_else(|| "Default".to_owned()),
            user_data_dir: None,
            ..SnapshotOptions::default()
        }),
        _ => None,
    }
}

/// The instructions printed while waiting for the companion extension.
#[must_use]
pub fn extension_instructions(directory: &Path) -> String {
    format!(
        "Waiting up to {} minutes for the Browser Commander extension in your own browser.\n\
         If it is not installed, open chrome://extensions, turn on Developer mode, click \"Load unpacked\", and choose:\n  {}",
        EXTENSION_TIMEOUT.as_secs() / 60,
        directory.display()
    )
}

// Missing tab evidence is never permission to close or navigate a user's tab.
fn extension_owned(origin: Option<&str>, current: &str) -> bool {
    !current.is_empty()
        && origin.is_some_and(|start| browser_cdp::registry_location(current, start))
}

async fn release_extension(relay: &ExtensionRelay, session: RelaySession, origin: Option<&str>) {
    if relay.tabs().await.is_ok_and(|tabs| {
        tabs.iter()
            .any(|tab| tab.tab_id == session.tab_id() && extension_owned(origin, &tab.url))
    }) {
        let _ = session.send("Page.close", json!({})).await;
    }
    let _ = session.detach().await;
}

#[test]
fn extension_cleanup_requires_a_live_owned_registry_tab() {
    let npm = Some("https://www.npmjs.com");
    assert!(extension_owned(npm, "https://www.npmjs.com/login"));
    assert!(!extension_owned(npm, "https://github.com/"));
    assert!(!extension_owned(npm, ""));
    assert!(!extension_owned(None, "https://www.npmjs.com/login"));
}

/// A connected browser that fills forms.
pub enum Automation {
    Launched(Box<RealBrowserLaunchResult>),
    Attached(Box<AttachedBrowser>),
    Snapshot(Box<SnapshotLaunchResult>),
    WebDriver(Box<crate::gecko::ManagedWebDriver>),
    Extension {
        relay: ExtensionRelay,
        session: Option<RelaySession>,
        owned_origin: Option<String>,
    },
}

#[allow(clippy::future_not_send)] // Browser Commander's native CDP adapter is intentionally !Sync.
impl Automation {
    /// Connects the browser that fills forms; `domains` are the sign-in
    /// domains a scoped import brings in.
    pub async fn connect(
        browser: &BrowserOptions,
        profile: &Path,
        verbose: bool,
        domains: &[&str],
    ) -> Result<Self> {
        Self::connect_with_visibility(browser, profile, verbose, domains, false).await
    }

    /// Start quietly for API work; the setup session escalates when interaction is needed.
    pub async fn connect_with_visibility(
        browser: &BrowserOptions,
        profile: &Path,
        verbose: bool,
        domains: &[&str],
        headless: bool,
    ) -> Result<Self> {
        if browser.keep_open
            && (browser.attach.is_some()
                || find_browser_source(&browser.channel)
                    .is_none_or(|source| source.control_protocol.as_deref() != Some("cdp")))
        {
            bail!("--keep-browser-open needs a dedicated Chromium profile");
        }
        if browser.attach == Some(AttachMode::Extension) {
            return connect_extension().await;
        }
        if browser_commander::browser::safari::is_safari_channel(&browser.channel) {
            anyhow::ensure!(
                browser.attach.is_none() && browser.import.is_none(),
                "Safari requires an isolated automation session"
            );
            let options = launch_options(browser, profile, verbose, domains);
            let driver = Box::pin(crate::webdriver_automation::connect(options, domains)).await?;
            return Ok(Self::WebDriver(Box::new(driver)));
        }
        let mut options = if headless {
            quiet_launch_options(browser, profile, verbose, domains)
        } else {
            launch_options(browser, profile, verbose, domains)
        };
        let background = !headless;
        if background {
            options
                .restrictions
                .retain(|flag| flag != "start-maximized");
        }
        // Keep Browser Commander's profile preparation, argument vector and CDP
        // readiness checks. LaunchServices controls activation on a fresh Mac.
        #[cfg(target_os = "macos")]
        let _launcher = if background && options.engine == EngineType::Chromiumoxide {
            Some(browser_cdp::background_launcher(&mut options)?)
        } else {
            None
        };
        if let Some(source) = snapshot_options(browser) {
            // Boxed: the launch future is large, and every step awaits it.
            let launched = Box::pin(launch_snapshot(source, options))
                .await
                .context("could not launch a snapshot of your browser profile")?;
            return Ok(Self::Snapshot(Box::new(launched)));
        }
        if find_browser_source(&browser.channel)
            .is_some_and(|source| source.control_protocol.as_deref() == Some("bidi"))
        {
            assert_dedicated_user_data_dir(profile)?;
            ensure_profile_ignored(profile, verbose).await?;
            let driver = Box::pin(crate::webdriver_automation::connect(options, domains))
                .await
                .with_context(|| {
                    format!(
                        "could not launch {} through WebDriver BiDi",
                        browser.channel
                    )
                })?;
            return Ok(Self::WebDriver(Box::new(driver)));
        }
        assert_dedicated_user_data_dir(profile)?;
        ensure_profile_ignored(profile, verbose).await?;
        let port = browser_cdp::configured_port()?;
        options.remote_debugging_port = port;
        let start = domains.first().map_or_else(
            || browser_cdp::DEFAULT_START.to_owned(),
            |domain| match *domain {
                "nuget.org" | "www.nuget.org" => {
                    "https://www.nuget.org/account/TrustedPublishing".to_owned()
                }
                "sonatype.com" | "central.sonatype.com" => {
                    "https://central.sonatype.com/publishing/namespaces".to_owned()
                }
                "npmjs.com" => "https://www.npmjs.com/".to_owned(),
                _ => format!("https://{domain}/"),
            },
        );
        options.args.push(start.clone());
        if let Some(attached) = browser_cdp::attach(profile, port, verbose, &start).await? {
            return Ok(attached);
        }
        if browser.keep_open {
            return browser_cdp::start_slot(profile, options, verbose, &start).await;
        }
        let launched = Box::pin(launch_real_browser(options))
            .await
            .context("could not launch the selected installed browser")?;
        if let Err(error) =
            browser_cdp::remember_endpoint(profile, launched.remote_debugging_port).await
        {
            if verbose {
                eprintln!("Could not record browser endpoint: {error:#}");
            }
        }
        if let Err(error) = browser_cdp::clean_launched(
            launched.remote_debugging_port,
            launched.page.as_ref(),
            &start,
        )
        .await
        {
            if verbose {
                eprintln!("Could not initialize browser tab: {error:#}");
            }
        }
        Ok(Self::Launched(Box::new(launched)))
    }

    fn page(&self) -> Option<&dyn EngineAdapter> {
        match self {
            Self::Launched(launched) => Some(launched.page.as_ref()),
            Self::Snapshot(launched) => Some(launched.launch.page.as_ref()),
            Self::Attached(_) | Self::Extension { .. } | Self::WebDriver(_) => None,
        }
    }

    /// Reuse the loaded registry page. Approval links always use goto instead.
    pub(crate) async fn ensure_registry(&mut self, url: &str) -> Result<()> {
        if let Self::Attached(browser) = self {
            return browser.select_origin(url, false).await.map(|_| ());
        }
        if self
            .evaluate("location.origin")
            .await
            .is_ok_and(|v| v == url.trim_end_matches('/'))
        {
            return Ok(());
        }
        self.goto(url).await
    }

    pub(crate) async fn close_approvals(&mut self) {
        if let Self::Attached(browser) = self {
            browser.close_approvals().await;
        } else if let Self::Extension {
            relay,
            session,
            owned_origin,
        } = self
        {
            if matches!(
                owned_origin.as_deref(),
                Some("https://www.npmjs.com" | "https://npmjs.com")
            ) {
                if let Some(active) = session.take() {
                    release_extension(relay, active, owned_origin.take().as_deref()).await;
                }
            }
        }
    }

    /// Always visit the fresh approval URL, including on a reused npm tab.
    pub(crate) async fn open_approval(&mut self, url: &str) -> Result<()> {
        self.navigate(url, true)
            .await
            .map_err(|_| anyhow::anyhow!("Could not open npm approval page"))
    }

    /// Opens `url`; the extension opens a new tab first, then navigates it.
    pub async fn goto(&mut self, url: &str) -> Result<()> {
        self.navigate(url, false).await
    }
    pub(crate) async fn navigate(&mut self, url: &str, refresh: bool) -> Result<()> {
        anyhow::ensure!(
            !url.to_ascii_lowercase().starts_with("about:blank"),
            "A real destination is required"
        );
        if let Self::WebDriver(driver) = self {
            return driver.goto(url).await;
        }
        if let Self::Attached(browser) = self {
            if !browser.select_origin(url, refresh).await? {
                browser.page.goto(url).await?.wait_for_navigation().await?;
            }
            return Ok(());
        }
        if let Some(page) = self.page() {
            page.goto(url).await?;
            return Ok(());
        }
        let Self::Extension {
            relay,
            session,
            owned_origin,
        } = self
        else {
            unreachable!("only the extension has no launched browser")
        };
        let tabs = relay.tabs().await?;
        let current = tabs
            .iter()
            .find(|t| session.as_ref().is_some_and(|s| s.tab_id() == t.tab_id));
        if !current.is_some_and(|tab| {
            extension_owned(owned_origin.as_deref(), &tab.url)
                || (owned_origin.is_none() && !refresh && tab.url == url)
        }) {
            if let Some(old) = session.take() {
                let _ = old.detach().await;
            }
            *owned_origin = None;
        }
        if let Some(active) = session.as_ref() {
            if !refresh && current.is_some_and(|tab| tab.url == url) {
                return Ok(());
            }
            let response = active.send("Page.navigate", json!({ "url": url })).await?;
            anyhow::ensure!(
                response["errorText"].is_null(),
                "Extension navigation failed"
            );
        } else {
            let existing = tabs.iter().find(|t| {
                !refresh
                    && !url.contains(['?', '#'])
                    && reqwest::Url::parse(url)
                        .is_ok_and(|u| !matches!(u.host_str(), Some("npmjs.com" | "www.npmjs.com")))
                    && t.url == url
            });

            let tab = if let Some(tab) = existing {
                tab.tab_id
            } else {
                relay.new_tab(Some(url)).await?
            };
            *session = Some(relay.session(tab).await?);
            if existing.is_some() {
                return Ok(());
            }
        }
        *owned_origin = Some(reqwest::Url::parse(url)?.origin().ascii_serialization());
        Ok(())
    }

    /// Evaluates `script` in the page and returns its value.
    pub async fn evaluate(&self, script: &str) -> Result<Value> {
        if let Self::WebDriver(driver) = self {
            return driver.evaluate(script).await;
        }
        if let Self::Attached(browser) = self {
            let result = browser.page.evaluate(script).await?;
            return Ok(result.value().cloned().unwrap_or(Value::Null));
        }
        if let Some(page) = self.page() {
            return Ok(page.evaluate(script).await?);
        }
        let Self::Extension {
            session: Some(session),
            ..
        } = self
        else {
            bail!("no page is open in your browser");
        };
        let response = session
            .send(
                "Runtime.evaluate",
                json!({ "expression": script, "returnByValue": true, "awaitPromise": true }),
            )
            .await?;
        if let Some(details) = response.get("exceptionDetails") {
            let message = details["exception"]["description"]
                .as_str()
                .or_else(|| details["text"].as_str())
                .unwrap_or("unknown error");
            return Err(anyhow!("the page script failed: {message}"));
        }
        Ok(response["result"]["value"].clone())
    }

    /// Restore the automated tab after the console is unlocked.
    pub(crate) async fn focus(&self) {
        if let Self::Attached(browser) = self {
            let _ = browser.page.bring_to_front().await;
        } else if let Self::Extension {
            session: Some(session),
            ..
        } = self
        {
            let _ = session.send("Page.bringToFront", json!({})).await;
        } else {
            let _ = self.evaluate("window.focus()").await;
        }
    }

    /// Clicks an element using native browser input.
    pub(crate) async fn click(&self, selector: &str) -> Result<()> {
        if let Self::WebDriver(driver) = self {
            return driver.click(selector).await;
        }
        if let Self::Attached(browser) = self {
            browser.page.find_element(selector).await?.click().await?;
            return Ok(());
        }
        if let Some(page) = self.page() {
            return Ok(page.click(selector).await?);
        }
        let Self::Extension {
            session: Some(session),
            ..
        } = self
        else {
            bail!("no page is open in your browser");
        };
        let selector = serde_json::to_string(selector)?;
        let position = self.evaluate(&format!(r"(() => {{
            const element = document.querySelector({selector});
            if (!element || element.matches(':disabled')) throw new Error('element unavailable');
            element.scrollIntoView({{ block: 'center', inline: 'center' }});
            const rect = element.getBoundingClientRect();
            const x = rect.x + rect.width / 2;
            const y = rect.y + rect.height / 2;
            if (!element.contains(document.elementFromPoint(x, y))) throw new Error('element is obscured');
            return {{ x, y }};
        }})()")).await?;
        for input in ["mousePressed", "mouseReleased"] {
            session
                .send(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": input, "x": position["x"], "y": position["y"],
                        "button": "left", "clickCount": 1,
                    }),
                )
                .await?;
        }
        Ok(())
    }

    /// Removes the cookies of `domains` from a launched profile; returns
    /// whether it could. The user's own browser is never touched.
    pub async fn clear_cookies(&self, domains: &[&str]) -> Result<bool> {
        if let Self::WebDriver(driver) = self {
            if driver.bidi.is_none() {
                // Safari discards the isolated session on close.
                return Ok(false);
            }
            crate::webdriver_automation::clear_cookies(driver, domains).await?;
            return Ok(true);
        }
        if let Self::Attached(browser) = self {
            browser.clear_cookies(domains).await?;
            return Ok(true);
        }
        let Some(page) = self.page() else {
            return Ok(false);
        };
        let state = page.export_storage_state().await?;
        page.restore_storage_state(expired_cookies(&state, domains))
            .await?;
        Ok(true)
    }

    /// Detaches from the user's browser or closes the launched one.
    pub async fn close(self) {
        match self {
            Self::Extension {
                mut relay,
                session,
                owned_origin,
            } => {
                if let Some(session) = session {
                    release_extension(&relay, session, owned_origin.as_deref()).await;
                }
                relay.close().await;
            }
            // Gracefully, so a relaunch can open the same profile again.
            Self::Launched(launched) => {
                let _ = launched.close().await;
            }
            Self::WebDriver(driver) => {
                let _ = driver.close().await;
            }
            Self::Attached(mut browser) => browser.close_owned().await,
            Self::Snapshot(_) => {}
        }
    }
}

async fn connect_extension() -> Result<Automation> {
    let directory = write_extension_directory(relay_extension_directory()?)?;
    let handler = directory.join("relay-handler.js");
    let source = std::fs::read_to_string(&handler)?;
    let background = source.replace("{ url: params.url }", "{ url: params.url, active: false }");
    anyhow::ensure!(
        source != background,
        "Background extension tabs unsupported"
    );
    let background=background.replace("return { tabId: tab.id };","prmCreated.add(tab.id); return { tabId: tab.id };").replace("await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);","try {await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);} catch {if(prmCreated.delete(tabId)) await chrome.tabs.remove(tabId); throw new Error('Cannot attach to registry tab');} prmCreated.delete(tabId);");
    std::fs::write(
        handler,
        format!("const prmCreated=new Set();\n{background}"),
    )?;
    let relay = ExtensionRelay::listen(RelayOptions {
        timeout: EXTENSION_TIMEOUT,
        ..RelayOptions::default()
    })
    .await?;
    eprintln!("{}", extension_instructions(&directory));
    relay.wait_for_extension().await?;
    Ok(Automation::Extension {
        relay,
        session: None,
        owned_origin: None,
    })
}
