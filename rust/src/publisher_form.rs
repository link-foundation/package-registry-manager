//! Wait for sign-in and verify trusted-publisher form submission without stdin.
use crate::browser::npm_prefill_script;
use crate::model::TrustedPublisherPrefill;
use crate::{
    automation::Automation, session_lock::ConsoleLock, sign_in_strategy::SignIn, Registry,
};
use anyhow::{bail, Result};
use serde_json::Value;
use std::time::{Duration, Instant};

/// Page access for deterministic tests and the live automated browser.
#[allow(async_fn_in_trait)]
pub trait PublisherPage {
    /// Pause interaction and restore the owned page after unlock.
    async fn pause(&self) -> Duration {
        Duration::ZERO
    }
    /// Evaluate a script without logging page secrets.
    async fn evaluate(&self, script: &str) -> Result<Value>;
}
impl PublisherPage for crate::automation::Automation {
    async fn pause(&self) -> Duration {
        ConsoleLock::default().wait(self.focus()).await
    }
    async fn evaluate(&self, script: &str) -> Result<Value> {
        Self::evaluate(self, script).await
    }
}

/// Script that checks the saved publisher row and server-side validation errors.
pub fn confirmation_script(config: &TrustedPublisherPrefill, pending: bool) -> Result<String> {
    let config = serde_json::to_string(config)?;
    let dom = include_str!("publisher-readback-dom.js")
        .trim()
        .trim_end_matches(';');
    Ok(format!("({dom})({config},{pending})"))
}

/// Wait for all required controls, including the project for a pending publisher.
#[allow(clippy::future_not_send)]
pub async fn wait_for_form(
    page: &impl PublisherPage,
    config: &TrustedPublisherPrefill,
    pending: bool,
    interval: Duration,
    timeout: Duration,
) -> Result<()> {
    wait_for_form_with_sign_in(page, config, pending, interval, timeout, None).await
}

#[allow(clippy::future_not_send)]
pub(crate) async fn wait_for_form_with_sign_in(
    page: &impl PublisherPage,
    config: &TrustedPublisherPrefill,
    pending: bool,
    interval: Duration,
    timeout: Duration,
    browser: Option<(&Automation, Registry)>,
) -> Result<()> {
    let mut deadline = Instant::now() + timeout;
    let script = npm_prefill_script(config, false)?;
    let mut lock = ConsoleLock::default();
    let mut announced = false;
    let mut rejected = false;
    let mut resumed = false;
    let mut sign_in = SignIn::default();
    println!("  Finish sign-in and 2FA in the browser; waiting for the trusted-publisher form.");
    loop {
        if let Some((browser, _)) = browser {
            let paused = lock.wait(browser.focus()).await;
            deadline += paused;
            sign_in.pause(paused);
        }
        if let Ok(result) = page.evaluate(&script).await {
            let fields = if pending {
                vec!["project", "organization", "repository", "workflow"]
            } else {
                vec!["organization", "repository", "workflow"]
            };
            if fields.iter().all(|field| {
                result["filled"]
                    .as_array()
                    .is_some_and(|values| values.iter().any(|value| value.as_str() == Some(field)))
            }) {
                return Ok(());
            }
        }
        if let Some((browser, registry)) = browser {
            let challenge = if registry == Registry::PyPi {
                browser
                    .evaluate(include_str!("authenticator-dom.js"))
                    .await
                    .unwrap_or_default()
            } else {
                Value::Null
            };
            if challenge.is_object() {
                if !announced {
                    announced = true;
                    println!("Enter the authentication code directly in PyPI and click Verify.");
                    browser.focus().await;
                    let state = browser
                        .evaluate(include_str!("authenticator-dom.js"))
                        .await
                        .unwrap_or_default();
                    if ["visible", "focused", "painted", "viewport"]
                        .iter()
                        .any(|key| state[*key] != true)
                    {
                        println!(
                            "Could not verify focus and rendering. Select the existing PyPI tab."
                        );
                    }
                }
                if challenge["rejected"] == true && !rejected {
                    println!("PyPI rejected the code. Try a fresh code directly in PyPI.");
                }
                rejected = challenge["rejected"] == true;
            } else if announced && !resumed {
                let url = if pending {
                    "/manage/account/publishing/".to_owned()
                } else {
                    let project = config.project.as_deref().unwrap_or_default();
                    format!(
                        "/manage/project/{}/settings/publishing/",
                        crate::registry_state::encode_uri_component(project)
                    )
                };
                let resume = format!("location.origin === 'https://pypi.org' && ['/', '/account/'].includes(location.pathname) && (location.assign({}), true)",serde_json::to_string(&url)?);
                resumed = browser.evaluate(&resume).await.is_ok_and(|v| v == true);
            }
            if !challenge.is_object() {
                sign_in.advance(browser, registry, "").await;
            }
            if sign_in.cancelled {
                bail!("Sign-in cancelled");
            }
        }
        if Instant::now() >= deadline {
            bail!(
                "timed out waiting for sign-in and the trusted-publisher form; nothing submitted"
            );
        }
        tokio::time::sleep(interval).await;
    }
}

/// Submit the ready form and wait for `PyPI`'s saved publisher row.
#[allow(clippy::future_not_send)]
pub async fn submit_form(
    page: &impl PublisherPage,
    config: &TrustedPublisherPrefill,
    pypi: bool,
    pending: bool,
    interval: Duration,
    timeout: Duration,
) -> Result<()> {
    page.pause().await;
    if pypi {
        if page
            .evaluate(&confirmation_script(config, pending)?)
            .await
            .is_ok_and(|state| state["confirmed"] == true)
        {
            return Ok(());
        }
        page.evaluate("document.documentElement.setAttribute('data-prm-submitting','1')")
            .await?;
    }
    if page.evaluate(&npm_prefill_script(config, true)?).await?["submitted"] != true {
        bail!("the form was not submitted; review the visible browser");
    }
    if !pypi {
        return Ok(());
    }
    let mut deadline = Instant::now() + timeout;
    let script = confirmation_script(config, pending)?;
    loop {
        deadline += page.pause().await;
        if let Ok(state) = page.evaluate(&script).await {
            if let Some(error) = state["error"].as_str().filter(|error| !error.is_empty()) {
                bail!(
                    "PyPI refused the {}publisher: {error}",
                    if pending { "pending " } else { "" }
                );
            }
            if state["confirmed"] == true {
                return Ok(());
            }
        }
        if Instant::now() >= deadline {
            bail!(
                "timed out verifying the PyPI {}publisher; release not started",
                if pending { "pending " } else { "" }
            );
        }
        tokio::time::sleep(interval).await;
    }
}
