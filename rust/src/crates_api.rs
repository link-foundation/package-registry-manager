//! The crates.io first publish through the crates.io API (#26).
//!
//! The automated browser holds the crates.io session, a short-lived token
//! limited to one crate is created from inside the page, handed only to the
//! `cargo publish` child process, used to attach the trusted publisher, then
//! revoked and the revocation verified. The token never reaches the DOM, the terminal, the
//! clipboard, or cargo's credentials file.

use std::collections::BTreeMap;
use std::fmt;
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use regex::Regex;
use serde_json::{json, Value};
use time::OffsetDateTime;

use crate::model::TrustedPublisherPrefill;
use crate::tokens::{TokenState, CRATES_TOKENS_URL};

/// Where the automated browser signs in to crates.io.
pub const CRATES_IO_URL: &str = "https://crates.io/";
/// Where a crates.io account verifies its email address.
pub const CRATES_PROFILE_URL: &str = "https://crates.io/settings/profile";
/// How long the first-publish token lives.
pub const TOKEN_LIFETIME: Duration = Duration::from_hours(1);
/// The only endpoints the first-publish token may call.
pub const TOKEN_SCOPES: [&str; 2] = ["publish-new", "trusted-publishing"];
/// How long the sign-in waits for the maintainer.
pub const SIGN_IN_TIMEOUT: Duration = Duration::from_mins(10);
/// The variable that hands the token to `cargo publish`.
pub const TOKEN_VARIABLE: &str = "CARGO_REGISTRY_TOKEN";

/// The `PUT /api/v1/me/tokens` body: one crate, two endpoints, one hour.
#[must_use]
pub fn token_request(crate_name: &str, now: OffsetDateTime) -> Value {
    let expires = now + TOKEN_LIFETIME;
    json!({
        "api_token": {
            "name": format!("prm-first-publish-{crate_name}"),
            "crate_scopes": [crate_name],
            "endpoint_scopes": TOKEN_SCOPES,
            "expired_at": crate::timestamps::millis(expires),
        }
    })
}

/// The `POST /api/v1/trusted_publishing/github_configs` body.
#[must_use]
pub fn github_config_request(crate_name: &str, publisher: &TrustedPublisherPrefill) -> Value {
    json!({
        "github_config": {
            "crate": crate_name,
            "repository_owner": publisher.organization,
            "repository_name": publisher.repository,
            "workflow_filename": publisher.workflow,
            "environment": publisher.environment.as_deref().filter(|name| !name.is_empty()),
        }
    })
}

/// A script that calls the crates.io API from inside the page with its
/// session cookie and returns `{ status, body }` to the tool, never to the DOM.
#[must_use]
pub fn page_fetch_script(method: &str, path: &str, body: Option<&Value>) -> String {
    let mut init = json!({
        "method": method,
        "credentials": "same-origin",
        "headers": { "accept": "application/json" },
    });
    if let Some(body) = body {
        init["headers"]["content-type"] = json!("application/json");
        init["body"] = json!(body.to_string());
    }
    format!(
        "(async () => {{\n  const response = await fetch({}, {init});\n  const body = await response.json().catch(() => null);\n  return {{ status: response.status, body, retryAfter: response.headers.get(\"retry-after\") }};\n}})()",
        json!(path)
    )
}

/// Clicks crates.io's "Log in with GitHub" button; returns whether it found one.
pub const LOGIN_CLICK_SCRIPT: &str = r#"(() => {
  const button = [...document.querySelectorAll("button, a")].find((element) =>
    /log\s*in with github/i.test(element.textContent || ""),
  );
  if (button) {
    button.click();
  }
  return Boolean(button);
})()"#;

/// The first error detail of a crates.io answer.
#[must_use]
pub fn error_detail(body: &Value) -> String {
    match &body["errors"][0]["detail"] {
        Value::Null => "no error detail".to_owned(),
        Value::String(detail) => detail.clone(),
        other => other.to_string(),
    }
}

/// The question asked once before the token is created.
#[must_use]
pub fn first_publish_question(
    crate_name: &str,
    version: Option<&str>,
    publisher: Option<&TrustedPublisherPrefill>,
) -> String {
    let release = version.map_or_else(
        || crate_name.to_owned(),
        |version| format!("{crate_name} v{version}"),
    );
    let attach = publisher.map_or_default(|publisher| {
        format!(", attach {} as trusted publisher", publisher.workflow)
    });
    format!(
        "Create a 1-hour token limited to crate {crate_name} with publish-new + trusted-publishing, publish {release}{attach}, revoke the token? [y/N] "
    )
}

/// Reads `version` from the `[package]` table of a Cargo.toml, or `None`
/// when it is inherited from the workspace.
#[must_use]
pub fn crate_version(directory: &Path) -> Option<String> {
    let text = std::fs::read_to_string(directory.join("Cargo.toml")).unwrap_or_default();
    let header = Regex::new(r"^\s*\[([^\]]+)\]").expect("static pattern must compile");
    let version =
        Regex::new(r#"^\s*version\s*=\s*["']([^"']+)["']"#).expect("static pattern must compile");
    let mut table = String::new();
    for line in text.lines() {
        if let Some(captures) = header.captures(line) {
            captures[1].trim().clone_into(&mut table);
        } else if let Some(captures) = version.captures(line).filter(|_| table == "package") {
            return Some(captures[1].to_owned());
        }
    }
    None
}

/// The token while it lives: never printed, and its bytes zeroed on drop.
pub struct Secret(String);

impl Secret {
    /// The token, for the requests that need it.
    #[must_use]
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Secret(<redacted>)")
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        let mut bytes = std::mem::take(&mut self.0).into_bytes();
        bytes.fill(0);
        std::hint::black_box(&bytes);
    }
}

/// What the crates.io page and the tool do for the API steps; the setup
/// session drives the automated browser, and tests replace it.
#[allow(async_fn_in_trait)] // Used only within this crate and its tests.
pub trait CratesHost {
    /// Whether to trace the API calls (`--verbose`); never the token.
    fn verbose(&self) -> bool {
        false
    }
    /// Evaluates `script` in the crates.io page and returns its value.
    async fn evaluate(&mut self, script: &str) -> Result<Value>;
    /// Opens `url` in the page.
    async fn goto(&mut self, url: &str) -> Result<()>;
    /// Let the visible browser complete authentication while polling for a session.
    async fn advance_sign_in(&mut self) -> Duration {
        Duration::ZERO
    }
    /// Runs `cargo publish` with `env` added to the child's environment only;
    /// returns its exit code.
    async fn publish(&mut self, env: &BTreeMap<String, String>) -> Result<i32>;
    /// Waits until the registry shows the crate.
    async fn wait_for_registry(&mut self) -> Result<()>;
    /// Calls the crates.io API with the token from the tool, never from the
    /// page; status 0 when the request failed.
    async fn token_call(
        &mut self,
        method: &str,
        path: &str,
        token: &str,
        body: Option<&Value>,
    ) -> (u16, Value);
    /// Asks crates.io whether the token still authenticates.
    async fn token_state(&mut self, token: &str) -> Option<TokenState>;
}

/// The crates.io session of the page, from `GET /api/v1/me`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CratesSession {
    pub signed_in: bool,
    pub login: Option<String>,
    pub email_verified: bool,
    pub email_sent: bool,
}

/// Reads the crates.io session of the page from `GET /api/v1/me`.
#[allow(clippy::future_not_send)] // The browser adapter is intentionally !Sync.
pub async fn read_session(host: &mut impl CratesHost) -> Result<CratesSession> {
    let answer = host
        .evaluate(&page_fetch_script("GET", "/api/v1/me", None))
        .await?;
    let user = &answer["body"]["user"];
    Ok(CratesSession {
        signed_in: answer["status"] == 200,
        login: user["login"].as_str().map(str::to_owned),
        email_verified: user["email_verified"] == true,
        email_sent: user["email_verification_sent"] == true,
    })
}

/// Signs the automated browser in to crates.io.
///
/// An existing session is kept; otherwise "Log in with GitHub" is clicked and
/// `/me` polled until it answers 200. crates.io lets only accounts with a verified email publish, so an
/// unverified one stops here with the settings link.
#[allow(clippy::future_not_send)] // The browser adapter is intentionally !Sync.
pub async fn sign_in(
    host: &mut impl CratesHost,
    interval: Duration,
    timeout: Duration,
) -> Result<CratesSession> {
    if !host
        .evaluate("location.origin")
        .await
        .is_ok_and(|v| v == "https://crates.io")
    {
        host.goto(CRATES_IO_URL).await?;
    }
    let mut session = read_session(host).await?;
    if !session.signed_in {
        eprintln!(
            "  Not signed in to crates.io; finish the GitHub sign-in in the automated browser."
        );
        if host.evaluate(LOGIN_CLICK_SCRIPT).await? != Value::Bool(true) {
            eprintln!("  Click \"Log in with GitHub\" on crates.io.");
        }
        let mut deadline = Instant::now() + timeout;
        while !session.signed_in {
            deadline += host.advance_sign_in().await;
            if Instant::now() > deadline {
                bail!("timed out waiting for the crates.io sign-in");
            }
            tokio::time::sleep(interval).await;
            session = read_session(host).await?;
        }
    }
    eprintln!(
        "  Signed in to crates.io as {}.",
        session.login.as_deref().unwrap_or("your account")
    );
    if !session.email_verified {
        let sent = if session.email_sent {
            " A verification email was sent; follow its link,"
        } else {
            " Add and verify an email address"
        };
        bail!(
            "crates.io only lets accounts with a verified email address publish or attach trusted publishers.{sent} at {CRATES_PROFILE_URL}, then re-run setup"
        );
    }
    Ok(session)
}

/// Collect all pages of authenticated settings. Never interpret a failed GET as an empty list.
#[allow(clippy::future_not_send)]
pub(crate) async fn settings(
    crate_name: &str,
    mut evaluate: impl AsyncFnMut(String) -> Result<Value>,
) -> Result<Vec<crate::model::PublisherIdentity>> {
    let mut publishers = Vec::new();
    let mut query = format!(
        "?crate={}",
        crate::registry_state::encode_uri_component(crate_name)
    );
    let mut seen = std::collections::BTreeSet::new();
    while !query.is_empty() {
        let parsed = reqwest::Url::parse(&format!("https://crates.io/{query}"))?;
        let mut filters = parsed.query_pairs().filter(|(key, _)| key == "crate");
        if let Some((_, name)) = filters.next() {
            if name != crate_name || filters.next().is_some() {
                bail!("invalid crates.io publisher pagination");
            }
        } else {
            query.push_str("&crate=");
            query.push_str(&crate::registry_state::encode_uri_component(crate_name));
        }
        if parsed.fragment().is_some()
            || !query.starts_with('?')
            || seen.len() >= 100
            || !seen.insert(query.clone())
        {
            bail!("invalid crates.io publisher pagination");
        }
        let script = page_fetch_script(
            "GET",
            &format!("/api/v1/trusted_publishing/github_configs{query}"),
            None,
        );
        let mut attempt = 0;
        let response = loop {
            crate::request_policy::crates_permit().await;
            let mut delay = crate::request_policy::retry_delay(None, attempt);
            if let Ok(Ok(response)) =
                tokio::time::timeout(Duration::from_secs(10), evaluate(script.clone())).await
            {
                if response["status"] == 200 && response["body"]["github_configs"].is_array() {
                    break response;
                }
                if response["status"] == 410 {
                    bail!("crates.io settings page unavailable or cancelled");
                }
                if response["status"] == 401 || response["status"] == 403 {
                    bail!("not signed in to crates.io or access denied; run package-registry-manager inspect --verify-publishers --keep-browser-open and sign in with GitHub in that profile");
                }
                if !matches!(
                    response["status"].as_u64(),
                    Some(408 | 429 | 500 | 502 | 503 | 504)
                ) {
                    bail!(
                        "invalid crates.io publisher settings response (HTTP {})",
                        response["status"]
                    );
                }
                delay =
                    crate::request_policy::retry_delay(response["retryAfter"].as_str(), attempt);
                if delay > Duration::from_secs(60) {
                    bail!("crates.io retry delay exceeds one minute");
                }
            }
            attempt += 1;
            if attempt == 3 {
                bail!("crates.io publisher settings temporarily unavailable after three attempts; retry shortly");
            }
            tokio::time::sleep(delay).await;
        };
        for row in response["body"]["github_configs"]
            .as_array()
            .expect("checked array")
        {
            let entries = crate::repository_identity::publisher_identities(row);
            if !row.is_object()
                || ["crate", "crate_id"]
                    .iter()
                    .any(|key| row.get(*key).is_some_and(|value| value != crate_name))
                || entries.len() != 1
                || entries[0]
                    .workflow
                    .as_deref()
                    .is_none_or(|s| s.trim().is_empty())
            {
                bail!("invalid crates.io publisher settings");
            }
            publishers.extend(entries);
        }
        let next = &response["body"]["meta"]["next_page"];
        if !next.is_null() && !next.is_string() {
            bail!("invalid crates.io publisher pagination");
        }
        response["body"]["meta"]["next_page"]
            .as_str()
            .unwrap_or_default()
            .clone_into(&mut query);
    }
    Ok(publishers)
}

#[allow(clippy::future_not_send)]
async fn configured(
    host: &mut impl CratesHost,
    name: &str,
    publisher: &TrustedPublisherPrefill,
) -> Result<bool> {
    Ok(
        settings(name, async |script: String| host.evaluate(&script).await)
            .await?
            .iter()
            .any(|entry| crate::repository_identity::publisher_matches(entry, publisher)),
    )
}

#[allow(clippy::future_not_send)]
async fn confirm(
    host: &mut impl CratesHost,
    name: &str,
    publisher: &TrustedPublisherPrefill,
    status: u16,
    body: &Value,
) -> Result<bool> {
    if !report_attach(status, body) {
        return Ok(false);
    }
    if !configured(host, name, publisher).await? {
        bail!("crates.io did not return the requested publisher after attachment");
    }
    println!("  crates.io stored the trusted publisher.");
    Ok(true)
}

/// Attaches the trusted publisher with the page's session cookie, for a crate
/// that already exists or when the token could not. Returns whether it worked.
#[allow(clippy::future_not_send)] // The browser adapter is intentionally !Sync.
pub async fn attach_with_session(
    host: &mut impl CratesHost,
    crate_name: &str,
    publisher: &TrustedPublisherPrefill,
) -> Result<bool> {
    if configured(host, crate_name, publisher).await? {
        return Ok(true);
    }
    let answer = host
        .evaluate(&page_fetch_script(
            "POST",
            "/api/v1/trusted_publishing/github_configs",
            Some(&github_config_request(crate_name, publisher)),
        ))
        .await?;
    confirm(
        host,
        crate_name,
        publisher,
        u16::try_from(answer["status"].as_u64().unwrap_or_default()).unwrap_or_default(),
        &answer["body"],
    )
    .await
}

fn report_attach(status: u16, body: &Value) -> bool {
    if (200..300).contains(&status) {
        return true;
    }
    eprintln!(
        "warning: crates.io did not attach the trusted publisher ({status}: {})",
        error_detail(body)
    );
    false
}

/// Publishes a crate for the first time through the crates.io API.
///
/// The token is revoked whatever happens, and the run fails while crates.io
/// still accepts it. Returns whether the trusted publisher was attached.
#[allow(clippy::future_not_send)] // The browser adapter is intentionally !Sync.
pub async fn first_publish(
    host: &mut impl CratesHost,
    crate_name: &str,
    publisher: Option<&TrustedPublisherPrefill>,
    now: OffsetDateTime,
) -> Result<bool> {
    let mut created = host
        .evaluate(&page_fetch_script(
            "PUT",
            "/api/v1/me/tokens",
            Some(&token_request(crate_name, now)),
        ))
        .await?;
    let status = created["status"].as_u64().unwrap_or_default();
    // The token lives only in `secret`, whose bytes are zeroed once revoked.
    let secret = match created["body"]["api_token"]["token"].take() {
        Value::String(token) if status == 200 && !token.is_empty() => Secret(token),
        _ => bail!(
            "crates.io did not create the first-publish token ({status}: {}); nothing was published",
            error_detail(&created["body"])
        ),
    };
    let token_id = created["body"]["api_token"]["id"].clone();
    println!("  Created a 1-hour first-publish token; it stays in this process only.");
    let outcome = publish_and_attach(host, crate_name, publisher, &secret).await;
    let revoked = revoke(host, &secret, &token_id).await;
    drop(secret);
    match (outcome, revoked) {
        (Ok(attached), Ok(())) => Ok(attached),
        (Err(failure), Ok(())) => Err(failure),
        (Ok(_), Err(error)) => Err(error),
        (Err(failure), Err(error)) => Err(anyhow!("{error:#}; the run failed before: {failure:#}")),
    }
}

#[allow(clippy::future_not_send)] // The browser adapter is intentionally !Sync.
async fn publish_and_attach(
    host: &mut impl CratesHost,
    crate_name: &str,
    publisher: Option<&TrustedPublisherPrefill>,
    secret: &Secret,
) -> Result<bool> {
    let mut env = BTreeMap::from([(TOKEN_VARIABLE.to_owned(), secret.expose().to_owned())]);
    let code = host.publish(&env).await;
    if let Some(copy) = env.remove(TOKEN_VARIABLE) {
        drop(Secret(copy));
    }
    let code = code?;
    if code != 0 {
        bail!("cargo exited with status {code}");
    }
    host.wait_for_registry().await?;
    let Some(publisher) = publisher else {
        return Ok(false);
    };
    if configured(host, crate_name, publisher).await? {
        return Ok(true);
    }
    let (status, body) = host
        .token_call(
            "POST",
            "/trusted_publishing/github_configs",
            secret.expose(),
            Some(&github_config_request(crate_name, publisher)),
        )
        .await;
    confirm(host, crate_name, publisher, status, &body).await
}

/// Revokes the token with `DELETE /api/v1/tokens/current`, falls back to the
/// page session, and verifies that crates.io rejects it.
#[allow(clippy::future_not_send)] // The browser adapter is intentionally !Sync.
async fn revoke(host: &mut impl CratesHost, secret: &Secret, token_id: &Value) -> Result<()> {
    let (status, _) = host
        .token_call("DELETE", "/tokens/current", secret.expose(), None)
        .await;
    let mut state = host.token_state(secret.expose()).await;
    if state != Some(TokenState::Revoked) && !token_id.is_null() {
        if host.verbose() {
            eprintln!("token revocation answered {status}; revoking through the browser session");
        }
        let id = match token_id {
            Value::String(id) => id.clone(),
            other => other.to_string(),
        };
        let _ = host
            .evaluate(&page_fetch_script(
                "DELETE",
                &format!("/api/v1/me/tokens/{id}"),
                None,
            ))
            .await;
        state = host.token_state(secret.expose()).await;
    }
    match state {
        Some(TokenState::Revoked) => {
            println!("  Revoked the first-publish token; crates.io rejects it now.");
            Ok(())
        }
        None => {
            eprintln!(
                "warning: crates.io gave no clear answer about the first-publish token; check that it is revoked at {CRATES_TOKENS_URL}"
            );
            Ok(())
        }
        Some(TokenState::Active) => bail!(
            "the first-publish token still authenticates on crates.io; revoke it at {CRATES_TOKENS_URL}"
        ),
    }
}

/// Check current settings once per published crate using a dedicated session.
#[allow(clippy::future_not_send)]
pub async fn verify_inspection(
    inspection: &mut crate::model::Inspection,
    browser: &crate::browser_options::BrowserOptions,
    profile: &Path,
    verbose: bool,
) -> Result<()> {
    for item in &mut inspection.packages {
        if item.registry == crate::model::Registry::CratesIo {
            item.configured_publishers = None;
            item.publisher_settings_verified = None;
        }
    }
    verify_selected(inspection, browser, profile, verbose, None, None).await
}

/// Share the authenticated browser with npm in a mixed verification batch.
#[allow(clippy::future_not_send)]
pub async fn verify_selected(
    inspection: &mut crate::model::Inspection,
    browser: &crate::browser_options::BrowserOptions,
    profile: &Path,
    verbose: bool,
    selected: Option<&str>,
    mut shared: Option<crate::automation::Automation>,
) -> Result<()> {
    let mut packages = inspection
        .packages
        .iter_mut()
        .filter(|p| {
            selected.is_none_or(|name| name == p.name)
                && p.configured_publishers.is_none()
                && p.registry == crate::model::Registry::CratesIo
                && p.exists_on_registry == Some(true)
        })
        .peekable();
    if packages.peek().is_none() {
        if let Some(page) = shared.take() {
            page.close().await;
        }
        return Ok(());
    }
    let connect = || {
        crate::automation::Automation::connect_with_visibility(
            browser,
            profile,
            verbose,
            &["crates.io"],
            !browser.keep_open,
        )
    };
    if shared.is_none() {
        shared = Some(connect().await?);
    }
    let mut recovered = false;
    let mut initialized = false;
    verify_batch(packages, &inspection.repository, async |script: String| {
        // Only settings GETs use this path. Recover at most once per batch.
        loop {
            let Some(page) = shared.as_mut() else {
                return Ok(json!({"status":410}));
            };
            if initialized || page.ensure_registry(CRATES_IO_URL).await.is_ok() {
                initialized = true;
                match page.evaluate(&script).await {
                    Ok(response) => return Ok(response),
                    Err(error) if error.to_string().to_lowercase().contains("cancel") => {
                        return Ok(json!({"status":410}));
                    }
                    Err(_) => {}
                }
            }
            if recovered {
                return Ok(json!({"status":410}));
            }
            recovered = true;
            if page.ensure_registry(CRATES_IO_URL).await.is_err() {
                if let Some(dead) = shared.take() {
                    dead.close().await;
                }
                shared = connect().await.ok();
                initialized = false;
            }
        }
    })
    .await;
    if let Some(page) = shared {
        page.close().await;
    }
    Ok(())
}

#[allow(clippy::future_not_send)]
async fn verify_batch<'a>(
    packages: impl Iterator<Item = &'a mut crate::model::Package>,
    repository: &crate::model::RepositoryInfo,
    mut evaluate: impl AsyncFnMut(String) -> Result<Value>,
) {
    let mut cache = BTreeMap::new();
    let mut denied = None;
    for package in packages {
        if denied.is_some() {
            package.configured_publishers = None;
            package.publisher_settings_verified = None;
            package.publisher_settings_reason.clone_from(&denied);
            continue;
        }
        let entries = match cache.entry(package.name.clone()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                match settings(&package.name, &mut evaluate).await {
                    Ok(entries) => entry.insert(entries),
                    Err(error) => {
                        package.configured_publishers = None;
                        package.publisher_settings_verified = None;
                        package.publisher_settings_reason = Some(error.to_string());
                        if error.to_string().starts_with("not signed in")
                            || error
                                .to_string()
                                .starts_with("crates.io settings page unavailable")
                        {
                            denied.clone_from(&package.publisher_settings_reason);
                        }
                        continue;
                    }
                }
            }
        };
        package.configured_publishers = Some(entries.clone());
        package.publisher_settings_reason = None;
        let urls = package.manifest_urls.clone();
        crate::repository_identity::compare_repositories(package, repository, &urls);
        crate::repository_identity::verify_publisher_settings(package, repository);
    }
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    #[tokio::test]
    async fn one_read_per_distinct_crate_in_each_batch() {
        let repo = crate::model::RepositoryInfo {
            root: String::new(),
            github_owner: Some("org".into()),
            github_repository: Some("project".into()),
            release_workflow: None,
            pages_workflow: None,
        };
        let mut packages = ["a", "a", "b"].map(|name| {
            crate::model::Package::new(
                crate::model::Registry::CratesIo,
                name.into(),
                None,
                "Cargo.toml".into(),
            )
        });
        let mut calls = 0;
        for _ in 0..3 {
            verify_batch(packages.iter_mut(), &repo, async |script: String| {
                assert!(script.contains("github_configs?crate="));
                calls += 1;
                Ok(json!({"status":200,"body":{"github_configs":[]}}))
            })
            .await;
        }
        assert_eq!(calls, 6);
        let mut attempts = 0;
        verify_batch(packages.iter_mut(), &repo, async |_| {
            attempts += 1;
            if attempts == 1 {
                return Ok(json!({"status":401}));
            }
            Ok(json!({"status":200,"body":{"github_configs":[]}}))
        })
        .await;
        assert_eq!(attempts, 1);
        assert!(packages[0].configured_publishers.is_none());
        assert!(packages[1].configured_publishers.is_none());
    }

    #[tokio::test]
    async fn retry_failed_page_without_reporting_an_empty_list() {
        let mut calls = 0;
        let result = settings("demo",async |_| {
            calls+=1;
            if calls==1 {bail!("navigation");}
            Ok(json!({"status":200,"body":{"github_configs":[{"repository":"owner/repo","workflow_filename":"release.yml"}]}}))
        }).await.unwrap();
        assert_eq!(calls, 2);
        assert_eq!(result.len(), 1);
    }
}
