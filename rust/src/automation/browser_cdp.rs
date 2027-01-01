//! Locate the running browser by the endpoint recorded in its dedicated profile.

use std::io::Write;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result};
use browser_commander::browser::cdp_endpoint::fetch_cdp_version;
use chromiumoxide::cdp::browser_protocol::network::DeleteCookiesParams;
use chromiumoxide::cdp::browser_protocol::target::{
    CloseTargetParams, CreateTargetParams, TargetId,
};
use chromiumoxide::error::CdpError;
use chromiumoxide::{Browser, Page};
use futures_util::StreamExt;
use reqwest::{redirect::Policy, Client, Url};
use serde::Deserialize;
use tokio::task::JoinHandle;

use super::{cookie_domain_matches, Automation};

mod process;

const ENDPOINT_FILE: &str = ".prm-cdp-endpoint";
const PROBE_TIMEOUT: Duration = Duration::from_millis(750);
const ATTACH_TIMEOUT: Duration = Duration::from_secs(10);

/// A page in a dedicated Chromium profile owned by another process.
pub struct AttachedBrowser {
    pub(super) page: Page,
    browser: Browser,
    profile: std::path::PathBuf,
    owned: Vec<(String, TargetId)>,
    _handler: ConnectionHandler,
}

// Dropping the connection must leave the running browser and its tabs open.
struct ConnectionHandler(JoinHandle<()>);

impl Drop for ConnectionHandler {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl AttachedBrowser {
    async fn connect(
        socket: String,
        tab: Option<&Tab>,
        profile: &Path,
        start: &str,
    ) -> Result<Self> {
        let (mut browser, mut events) = Browser::connect(socket).await?;
        let handler = ConnectionHandler(tokio::spawn(async move {
            while events.next().await.is_some() {}
        }));
        // Browser Commander 0.22.1 skips existing target discovery when it
        // connects through Chromiumoxide, so it opens a new tab each time.
        browser.fetch_targets().await?;
        let mut owned = Vec::new();
        let page = if let Some(tab) = tab {
            let id = TargetId::new(&tab.id);
            loop {
                match browser.get_page(id.clone()).await {
                    Ok(page) => break page,
                    Err(CdpError::NotFound) => tokio::time::sleep(Duration::from_millis(20)).await,
                    Err(error) => return Err(error.into()),
                }
            }
        } else if let Some(page) = browser.pages().await?.into_iter().next() {
            page
        } else {
            // A live browser can have no transport tab. Create the destination
            // directly and keep the same ownership journal as subsequent tabs.
            let (id, page) = Self::open_target(&browser, profile, start).await?;
            owned.push((start.to_owned(), id));
            page
        };
        let connection = Self {
            profile: profile.to_owned(),
            owned,
            page,
            browser,
            _handler: handler,
        };
        connection.reap().await?;
        Ok(connection)
    }

    /// Import only registry cookies into a live profile, without replacing login data.
    pub(crate) async fn import_cookies(
        &self,
        source: crate::browser_options::ImportSource,
        domains: &[&str],
    ) -> Result<bool> {
        use browser_commander::{read_browser_cookies, BrowserCookieReadOptions};
        let filters = domains
            .iter()
            .map(|domain| (*domain).to_owned())
            .collect::<Vec<_>>();
        let mut cookies = Vec::new();
        for cookie in tokio::task::spawn_blocking(move || {
            let mut found = Vec::new();
            for domain in filters {
                let mut read = BrowserCookieReadOptions::new(&source.browser);
                read.profile.clone_from(&source.profile);
                read.domain_filter = Some(domain);
                read.cache = false;
                found.extend(read_browser_cookies(read)?);
            }
            anyhow::Ok(found)
        })
        .await??
        {
            if cookie_domain_matches(&cookie.domain, domains) {
                let mut value = serde_json::to_value(cookie)?;
                if value["expires"].as_i64().is_some_and(|expiry| expiry < 0) {
                    value
                        .as_object_mut()
                        .context("invalid browser cookie")?
                        .remove("expires");
                }
                cookies.push(serde_json::from_value(value)?);
            }
        }
        if cookies.is_empty() {
            return Ok(false);
        }
        self.browser.set_cookies(cookies).await?;
        Ok(true)
    }

    pub(super) async fn clear_cookies(&self, domains: &[&str]) -> Result<()> {
        let cookies = self
            .browser
            .get_cookies()
            .await?
            .into_iter()
            .filter(|cookie| cookie_domain_matches(&cookie.domain, domains))
            .map(|cookie| DeleteCookiesParams {
                name: cookie.name,
                url: None,
                domain: Some(cookie.domain),
                path: Some(cookie.path),
                partition_key: cookie.partition_key,
            })
            .collect();
        self.page.delete_cookies(cookies).await?;
        Ok(())
    }
}

pub(super) fn configured_port() -> Result<Option<u16>> {
    std::env::var_os("PRM_BROWSER_CDP_PORT")
        .map(|value| {
            let value = value.to_str().unwrap_or_default();
            let port = value.parse::<u16>().ok().filter(|port| *port > 0);
            port.filter(|_| value.bytes().all(|byte| byte.is_ascii_digit()))
                .context("PRM_BROWSER_CDP_PORT must be an integer from 1 to 65535")
        })
        .transpose()
}

fn socket_port(socket: &str) -> Option<u16> {
    let (port, id) = socket
        .strip_prefix("ws://127.0.0.1:")?
        .split_once("/devtools/browser/")?;
    (!id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte)))
    .then(|| port.parse::<u16>().ok().filter(|port| *port != 0))
    .flatten()
}

async fn browser_socket(port: u16) -> Option<String> {
    fetch_cdp_version(port, PROBE_TIMEOUT)
        .await
        .filter(|socket| socket_port(socket) == Some(port))
}

pub(super) async fn remember_endpoint(profile: &Path, port: u16) -> Result<()> {
    if let Some(socket) = browser_socket(port).await {
        let mut file = tempfile::NamedTempFile::new_in(profile)?;
        writeln!(file, "{socket}")?;
        file.persist(profile.join(ENDPOINT_FILE))?;
    }
    Ok(())
}

async fn running_endpoint(profile: &Path, port: Option<u16>) -> Option<(u16, String)> {
    let requested = port;
    let recorded = std::fs::read_to_string(profile.join(ENDPOINT_FILE)).unwrap_or_default();
    let active = std::fs::read_to_string(profile.join("DevToolsActivePort")).unwrap_or_default();
    let mut lines = active.lines();
    let chrome = match (lines.next(), lines.next()) {
        (Some(port), Some(target)) => format!("ws://127.0.0.1:{port}{target}"),
        _ => String::new(),
    };
    for endpoint in [recorded.trim(), &chrome] {
        if let Some(port) =
            socket_port(endpoint).filter(|value| requested.is_none_or(|wanted| wanted == *value))
        {
            if let Some(socket) = browser_socket(port)
                .await
                .filter(|socket| socket == endpoint)
            {
                return Some((port, socket));
            }
        }
    }
    // A browser launched with a fixed port may predate the recorded endpoint.
    if !recorded.is_empty() && requested.is_none() {
        let _ = std::fs::remove_file(profile.join(ENDPOINT_FILE));
    }
    let port = process::debugging_port(profile)
        .await
        .filter(|value| requested.is_none_or(|wanted| wanted == *value))?;
    Some((port, browser_socket(port).await?))
}

#[derive(Deserialize)]
struct Tab {
    id: String,
    url: String,
    #[serde(rename = "type")]
    kind: String,
}

fn background_target(url: &str) -> CreateTargetParams {
    let mut target = CreateTargetParams::new(url);
    target.background = Some(true);
    target
}

pub(super) const DEFAULT_START: &str = "chrome://version/";

fn npm_approval(url: &str) -> bool {
    Url::parse(url).is_ok_and(|u| {
        matches!(u.host_str(), Some("npmjs.com" | "www.npmjs.com"))
            && (u.path().starts_with("/auth/")
                || u.path() == "/login"
                || u.path().starts_with("/login/"))
    })
}

fn matches_start(url: &str, start: &str) -> bool {
    if start == DEFAULT_START {
        // A connection without a registry should resume the running page.
        !url.is_empty() && !url.starts_with("about:blank")
    } else {
        same_origin(url, start)
    }
}

pub(super) fn registry_location(current: &str, start: &str) -> bool {
    current.is_empty()
        || current.starts_with("chrome-error:")
        || same_origin(current, start)
        || (same_origin(start, "https://www.nuget.org")
            && [
                "https://login.live.com",
                "https://login.microsoft.com",
                "https://login.microsoftonline.com",
            ]
            .iter()
            .any(|allowed| same_origin(current, allowed)))
        || (same_origin(start, "https://central.sonatype.com")
            && same_origin(current, "https://identity.sonatype.com"))
        || (same_origin(current, "https://github.com")
            && !same_origin(start, "https://www.npmjs.com")
            && !same_origin(start, "https://npmjs.com"))
}

fn same_origin(url: &str, start: &str) -> bool {
    Url::parse(url)
        .ok()
        .zip(Url::parse(start).ok())
        .is_some_and(|(page, target)| page.scheme() == "https" && page.origin() == target.origin())
}

impl AttachedBrowser {
    async fn open_target(
        browser: &Browser,
        profile: &Path,
        start: &str,
    ) -> Result<(TargetId, Page)> {
        let id = browser
            .execute(background_target(start))
            .await?
            .result
            .target_id;
        let record = Self::record(profile, &id);
        let attached = async {
            let mut file = std::fs::File::create_new(&record)?;
            write!(
                file,
                "{}\n{}",
                id.inner(),
                Url::parse(start)?.origin().ascii_serialization()
            )?;
            loop {
                match browser.get_page(id.clone()).await {
                    Ok(page) => return Ok::<_, anyhow::Error>(page),
                    Err(CdpError::NotFound) => tokio::time::sleep(Duration::from_millis(20)).await,
                    Err(error) => return Err(error.into()),
                }
            }
        };
        match tokio::time::timeout(ATTACH_TIMEOUT, attached)
            .await
            .context("Timed out attaching registry target")
            .and_then(std::convert::identity)
        {
            Ok(page) => Ok((id, page)),
            Err(error) => {
                if browser.execute(CloseTargetParams::new(id)).await.is_ok() {
                    let _ = std::fs::remove_file(record);
                }
                Err(error)
            }
        }
    }

    fn record(profile: &Path, id: &TargetId) -> std::path::PathBuf {
        profile.join(format!(".prm-target-{}-{}", std::process::id(), id.inner()))
    }

    pub(super) async fn close_approvals(&mut self) {
        let pending = std::mem::take(&mut self.owned);
        let (approvals, other) = pending.into_iter().partition(|(url, _)| npm_approval(url));
        self.owned = approvals;
        self.close_owned().await;
        self.owned = other;
    }

    pub(super) async fn close_owned(&mut self) {
        for (start, id) in std::mem::take(&mut self.owned) {
            if let Ok(page) = self.browser.get_page(id.clone()).await {
                if let Ok(Some(current)) = page.url().await {
                    if !registry_location(&current, &start) {
                        let _ = std::fs::remove_file(Self::record(&self.profile, &id));
                        continue;
                    }
                }
            }
            if self
                .browser
                .execute(CloseTargetParams::new(id.clone()))
                .await
                .is_ok()
            {
                let _ = std::fs::remove_file(Self::record(&self.profile, &id));
            }
        }
    }

    async fn reap(&self) -> Result<()> {
        for entry in std::fs::read_dir(&self.profile)?.flatten() {
            let name = entry.file_name();
            let Some((pid, id)) = name
                .to_str()
                .and_then(|s| s.strip_prefix(".prm-target-"))
                .and_then(|s| s.split_once('-'))
            else {
                continue;
            };
            if pid.parse::<u32>().is_err()
                || id.len() != 32
                || !id.bytes().all(|b| b.is_ascii_hexdigit())
            {
                continue;
            }
            let Ok(record) = std::fs::read_to_string(entry.path()) else {
                continue;
            };
            let Some((stored, origin)) = record.split_once('\n') else {
                continue;
            };
            if stored != id {
                continue;
            }
            let dead = if cfg!(windows) {
                std::process::Command::new("tasklist")
                    .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
                    .output()
                    .is_ok_and(|output| output.status.success() && !output.stdout.contains(&b'"'))
            } else {
                std::process::Command::new("ps")
                    .args(["-p", pid])
                    .output()
                    .is_ok_and(|output| output.status.code() == Some(1))
            };
            if !dead {
                continue;
            }
            if let Ok(page) = self.browser.get_page(TargetId::new(id)).await {
                let Ok(Some(current)) = page.url().await else {
                    continue;
                };
                if !registry_location(&current, origin) {
                    let _ = std::fs::remove_file(entry.path());
                    continue;
                }
            }
            if self
                .browser
                .execute(CloseTargetParams::new(TargetId::new(id)))
                .await
                .is_ok()
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        Ok(())
    }

    /// Reuse by target ID through provider redirects. Never navigate a transport tab.
    pub(super) async fn select_origin(&mut self, start: &str, refresh: bool) -> Result<bool> {
        anyhow::ensure!(
            !start.to_ascii_lowercase().starts_with("about:blank"),
            "A real destination is required"
        );
        for (url, id) in &self.owned {
            if same_origin(url, start) {
                if let Ok(page) = self.browser.get_page(id.clone()).await {
                    let current = page.url().await?.unwrap_or_default();
                    if !registry_location(&current, start) {
                        continue;
                    }
                    self.page = page;
                    return Ok(!refresh && (current == start || !same_origin(&current, start)));
                }
            }
        }
        for page in self.browser.pages().await? {
            let current = page.url().await.ok().flatten().unwrap_or_default();
            if same_origin(&current, start) && !npm_approval(&current) && !npm_approval(start) {
                self.page = page;
                return Ok(!refresh && current == start);
            }
        }
        let (id, page) = Self::open_target(&self.browser, &self.profile, start).await?;
        self.owned.push((start.to_owned(), id));
        self.page = page;
        Ok(true)
    }
}

// CDP transport diagnostics may contain a private WebSocket URL.
fn attachment_error(message: &str) -> anyhow::Error {
    if message.contains("Browser.setDownloadBehavior")
        || message
            .to_ascii_lowercase()
            .contains("browser context management is not supported")
    {
        anyhow::anyhow!("Browser context management is unsupported")
    } else {
        anyhow::anyhow!("could not attach to the running browser")
    }
}

pub(super) async fn attach(
    profile: &Path,
    port: Option<u16>,
    verbose: bool,
    start: &str,
) -> Result<Option<Automation>> {
    let Some((port, socket)) = running_endpoint(profile, port).await else {
        return Ok(None);
    };
    let client = cdp_client()?;
    let tabs = page_tabs(&client, port)
        .await
        .map_err(|_| anyhow::anyhow!("could not list running browser tabs"))?;
    let target = tabs.iter().find(|tab| matches_start(&tab.url, start));
    let connection = tokio::time::timeout(
        ATTACH_TIMEOUT,
        AttachedBrowser::connect(socket, target.or_else(|| tabs.first()), profile, start),
    )
    .await
    .context("timed out attaching to the running browser")?
    .map_err(|error| attachment_error(&error.to_string()))?;
    if verbose {
        eprintln!("Attached to the running browser for the dedicated profile");
    }
    Ok(Some(Automation::Attached(Box::new(connection))))
}

pub(super) async fn clean_launched(
    port: u16,
    page: &dyn browser_commander::EngineAdapter,
    start: &str,
) -> Result<()> {
    let client = cdp_client()?;
    let selected = page.target_id().await?;
    if let Some(selected) = selected {
        let tabs = page_tabs(&client, port).await?;
        if tabs.iter().any(|tab| {
            tab.id == selected && (tab.url.is_empty() || tab.url.starts_with("about:blank"))
        }) {
            page.goto(start).await?;
        }
    }
    Ok(())
}

fn cdp_client() -> Result<Client> {
    Ok(Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(PROBE_TIMEOUT)
        .build()?)
}

async fn page_tabs(client: &Client, port: u16) -> Result<Vec<Tab>> {
    let response = client
        .get(format!("http://127.0.0.1:{port}/json/list"))
        .send()
        .await?
        .error_for_status()?;
    let tabs: Vec<Tab> = serde_json::from_slice(&response.bytes().await?)?;
    Ok(tabs.into_iter().filter(|tab| tab.kind == "page").collect())
}

/// A normal launched browser has a kill-on-drop owner. For an explicitly
/// persistent slot, spawn a separate process group and retain only CDP.
pub(super) async fn start_slot(
    profile: &Path,
    mut options: browser_commander::browser::real_browser::RealBrowserOptions,
    verbose: bool,
    start: &str,
) -> Result<Automation> {
    use browser_commander::browser::{
        real_browser::build_real_browser_args, system_browser::resolve_browser_executable,
    };
    use std::process::{Command, Stdio};
    if options.migrate_from.is_some()
        || options
            .preferences
            .as_object()
            .is_some_and(|prefs| !prefs.is_empty())
    {
        anyhow::bail!("Seed the dedicated profile with imports and preferences before starting a persistent browser");
    }
    std::fs::create_dir_all(profile)?;
    let executable = resolve_browser_executable(
        options.browser_channel(),
        options.executable_path.as_deref(),
    )?;
    let port = if let Some(port) = options.remote_debugging_port {
        port
    } else {
        std::net::TcpListener::bind(("127.0.0.1", 0))?
            .local_addr()?
            .port()
    };
    options.remote_debugging_port = Some(port);
    options.user_data_dir = Some(profile.canonicalize()?);
    options.headless = false;
    let mut command = Command::new(executable);
    command
        .args(build_real_browser_args(&options)?)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        command.process_group(0);
    }
    let mut child = command.spawn()?;
    let ready = async {
        for attempt in 0..30 {
            if child.try_wait()?.is_some() {
                anyhow::bail!("dedicated browser exited before CDP was ready");
            }
            if process::debugging_port(profile).await == Some(port)
                && browser_socket(port).await.is_some()
            {
                remember_endpoint(profile, port).await?;
                return attach(profile, Some(port), verbose, start)
                    .await?
                    .context("dedicated browser disappeared");
            }
            tokio::time::sleep(Duration::from_millis(50 * (attempt + 1).min(8))).await;
        }
        anyhow::bail!("dedicated browser did not expose a matching profile and CDP port")
    }
    .await;
    if ready.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    } else {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    ready
}

#[cfg(target_os = "macos")]
pub(super) fn background_launcher(
    options: &mut browser_commander::browser::real_browser::RealBrowserOptions,
) -> Result<tempfile::TempDir> {
    use browser_commander::browser::system_browser::resolve_browser_executable;
    use std::os::unix::fs::{symlink, PermissionsExt};
    let executable = resolve_browser_executable(
        options.browser_channel(),
        options.executable_path.as_deref(),
    )?;
    let directory = tempfile::tempdir()?;
    if let Some(bundle) = executable
        .ancestors()
        .find(|p| p.extension().is_some_and(|ext| ext == "app"))
    {
        symlink(bundle, directory.path().join("browser.app"))?;
        let script = directory.path().join("launch");
        std::fs::write(
            &script,
            r#"#!/bin/sh
exec /usr/bin/open -g -n -W -a "${0%/*}/browser.app" --args "$@"
"#,
        )?;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))?;
        options.executable_path = Some(script);
    }
    Ok(directory)
}

#[cfg(test)]
mod tests {
    use super::{background_target, matches_start, DEFAULT_START};

    #[test]
    fn attachment_errors_are_private_and_first_target_has_a_destination() {
        let start = "https://www.npmjs.com/login";
        let target = background_target(start);
        assert_eq!(target.url, start);
        assert_eq!(target.background, Some(true));
        assert_eq!(
            super::attachment_error(
                "Browser context management is not supported at ws://localhost/private"
            )
            .to_string(),
            "Browser context management is unsupported"
        );
        assert_eq!(
            super::attachment_error("connection refused at ws://localhost/private").to_string(),
            "could not attach to the running browser"
        );
    }

    #[test]
    fn generic_reconnect_keeps_the_running_page() {
        let page = "data:text/html,<main>approval smoke</main>";
        assert!(matches_start(page, DEFAULT_START));
        for url in ["", "about:blank", "about:blank#prm-old"] {
            assert!(!matches_start(url, DEFAULT_START));
        }
        assert!(!matches_start(page, "https://crates.io/"));
    }

    #[test]
    fn private_targets_preserve_repurposed_tabs() {
        let start = "https://www.npmjs.com/auth/cli/example";
        assert!(super::registry_location(
            "https://www.npmjs.com/login",
            start
        ));
        assert!(!super::registry_location("https://github.com/", start));
        assert!(!super::registry_location("http://example.org/", start));
    }

    #[test]
    fn repeated_passive_checks_reuse_only_the_requested_origin() {
        let tabs = [
            "https://www.npmjs.com/settings",
            "https://crates.io/me",
            "https://crates.io.evil.example/",
        ];
        let mut created = 0;
        for start in [
            "https://crates.io/",
            "https://www.npmjs.com/",
            "https://crates.io/",
        ] {
            let matching = tabs.iter().filter(|url| matches_start(url, start)).count();
            created += usize::from(matching == 0);
            assert_eq!(matching, 1);
        }
        assert_eq!(created, 0);
        assert_eq!(
            background_target("https://crates.io/").background,
            Some(true)
        );
        assert!(!matches_start(
            "https://crates.io:123/",
            "https://crates.io/"
        ));
    }
}
