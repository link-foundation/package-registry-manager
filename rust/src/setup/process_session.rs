//! Interactive setup commands and npm approval retries.

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::{ensure, Context, Result};
use std::time::Duration;
use tokio::time::{sleep, timeout, Instant};

use tokio::sync::{mpsc, oneshot, watch};

use super::Session;
use crate::approvals::{approval_deadline, browser, next_approval, LinkKind, TWO_FACTOR_HINT};
use crate::auth_urls::{
    node_options_with_shim, run_interactive_controlled, write_tty_shim, ApprovalControl,
    CommandOutput,
};
use crate::model::{CommandSpec, SetupStep};

#[derive(Debug)]
struct ApprovalOpenFailure(&'static str);

impl std::fmt::Display for ApprovalOpenFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "npm approval delivery failed ({}). Reconnect the browser and check registry and publisher state before resuming setup.", self.0)
    }
}

impl std::error::Error for ApprovalOpenFailure {}

fn delivered(url: &str, actual: &str) -> bool {
    let (Ok(request), Ok(page)) = (reqwest::Url::parse(url), reqwest::Url::parse(actual)) else {
        return false;
    };
    if [&request, &page].iter().any(|u| {
        !u.username().is_empty()
            || u.password().is_some()
            || u.fragment().is_some()
            || (u.path() == "/login" && u.query_pairs().filter(|(k, _)| k == "next").count() > 1)
    }) {
        return false;
    }
    let redirects = |login: &reqwest::Url, target: &reqwest::Url| {
        login.path() == "/login"
            && login.query_pairs().any(|(key, next)| {
                key == "next"
                    && next
                        == target
                            .as_str()
                            .strip_prefix(&target.origin().ascii_serialization())
                            .unwrap_or_default()
            })
    };
    let next = |url: &reqwest::Url| {
        let mut values = url.query_pairs().filter(|(key, _)| key == "next");
        let value = values.next()?.1.into_owned();
        (values.next().is_none() && value.starts_with('/') && !value.starts_with("//"))
            .then_some(value)
    };
    let target = if request.path() == "/login" {
        next(&request)
    } else {
        Some(format!(
            "{}{}",
            request.path(),
            request
                .query()
                .map_or_else(String::new, |q| format!("?{q}"))
        ))
    };
    (request.scheme() == "https"
        && request.host_str() == Some("www.npmjs.com")
        && request.origin() == page.origin()
        && page.path() == "/escalate/webauthn"
        && target.is_some()
        && next(&page) == target)
        || request == page
        || (request.origin() == page.origin()
            && (redirects(&request, &page) || redirects(&page, &request)))
}

pub(super) fn no_publishers(output: &str) -> bool {
    output.trim() == "[]"
        || (output.lines().any(|line| {
            let text = line.trim().to_ascii_lowercase();
            text.starts_with("no trust configurations found for package")
                || text.starts_with("no trusted publisher")
        }) && !crate::npm_package::lists_trusted_publisher(output))
}

#[derive(Default)]
struct ApprovalSession {
    lock: crate::session_lock::ConsoleLock,
    #[cfg(target_os = "macos")]
    tab: Option<crate::native_browser::NativeTab>,
}

#[allow(clippy::future_not_send)]
impl Session<'_> {
    fn approval_message(&self, message: &str) {
        if self.options.execute {
            println!("{message}");
        } else {
            // Verification may be writing a JSON report to stdout.
            eprintln!("{message}");
        }
    }

    async fn before_write_retry(&mut self, step: &SetupStep) -> Result<()> {
        ensure!(
            step.id != "stage-publish",
            "Check npm stage list before resuming. No second upload attempted."
        );
        if step.id == "first-publish" {
            let mut item = self.plan.package.clone();
            if let Some(version) = self.values.get("version") {
                item.version = Some(version.clone());
            }
            let state = self.client.probe_package(&item).await;
            ensure!(
                item.version.is_some() && state.exists == Some(false)
                    && state.audit.get("manifest_version_exists") == Some(&serde_json::Value::Bool(false)),
             "npm may already have accepted the package. Verify the exact registry version and integrity before resuming. Publish was not repeated.");
        } else if step.id == "attach-trusted-publisher" {
            let list = self
                .plan
                .steps
                .iter()
                .find(|s| s.id == "verify-trusted-publisher")
                .cloned()
                .context("missing trust check")?;
            let result = Box::pin(self.run_process(&list, false)).await?;
            ensure!(
                result.code == 0 && no_publishers(&result.stdout),
                "Check npm trust list before resuming. The publisher write was not repeated."
            );
        }
        Ok(())
    }

    async fn open_live(
        &mut self,
        url: &str,
        automate: bool,
        monitor: bool,
    ) -> Result<(), ApprovalOpenFailure> {
        self.open(url, automate)
            .await
            .map_err(|_| ApprovalOpenFailure("target unavailable"))?;
        if !monitor {
            return Ok(());
        }
        let page = self
            .browser
            .as_ref()
            .ok_or(ApprovalOpenFailure("target disconnected"))?;
        for _ in 0..10 {
            if page
                .evaluate("location.href")
                .await
                .is_ok_and(|value| value.as_str().is_some_and(|actual| delivered(url, actual)))
            {
                return Ok(());
            }
            sleep(Duration::from_millis(100)).await;
        }
        Err(ApprovalOpenFailure("navigation unverified"))
    }

    async fn deliver_approval(
        &mut self,
        url: &str,
        automate: bool,
        monitor: bool,
    ) -> Result<(), ApprovalOpenFailure> {
        let deadline = Instant::now() + crate::approvals::APPROVAL_WINDOW;
        for attempt in 0..2 {
            if Instant::now() >= deadline {
                return Err(ApprovalOpenFailure("link expired"));
            }
            let result = timeout(
                Duration::from_secs(30),
                self.open_live(url, automate, monitor),
            )
            .await
            .unwrap_or(Err(ApprovalOpenFailure("navigation timed out")));
            if result.is_ok() || !monitor || attempt == 1 {
                return result;
            }
            if let Some(prior) = self.browser.take() {
                prior.close().await;
            }
            self.approval_message(
                "Approval target unavailable. Reconnecting once for the same link.",
            );
        }
        unreachable!()
    }

    pub(super) async fn run_process(
        &mut self,
        step: &SetupStep,
        mirror: bool,
    ) -> Result<CommandOutput> {
        self.run_process_with(step, mirror, &BTreeMap::new()).await
    }

    pub(super) async fn run_process_with(
        &mut self,
        step: &SetupStep,
        mirror: bool,
        extra: &BTreeMap<String, String>,
    ) -> Result<CommandOutput> {
        let (command, cwd) = self.prepare(step)?;
        let npm = matches!(command.program.as_str(), "npm" | "npx");
        let mut env = extra.clone();
        if npm {
            env.extend(self.npm_env());
            self.detect_default_browser().await;
            if self.shim.is_none() {
                self.shim = Some(write_tty_shim()?);
            }
            if let Some((_, shim)) = &self.shim {
                let existing = env
                    .get("NODE_OPTIONS")
                    .cloned()
                    .or_else(|| std::env::var("NODE_OPTIONS").ok());
                env.insert(
                    "NODE_OPTIONS".to_owned(),
                    node_options_with_shim(existing.as_deref(), &shim.to_string_lossy()),
                );
            }
        }
        let trust_create = npm && step.id == "attach-trusted-publisher";
        let mut approval = ApprovalSession::default();
        let outcome = async {
            let mut attempt = 1;
            let mut attempted = false;
            loop {
                if npm {
                    approval.lock.wait(async {}).await;
                    approval.lock.interrupted = false;
                    if attempted {
                        if step.id == "stage-publish" {
                            anyhow::bail!(
                                "Check npm stage list before resuming. No second upload attempted."
                            );
                        }
                        self.before_write_retry(step).await?;
                    }
                    attempted = true;
                }
                // Each attempt holds the subprocess buffer and browser watcher across awaits.
                let (result, linked, failure) = Box::pin(self.run_once(
                    &command,
                    &cwd,
                    &env,
                    mirror,
                    &mut approval,
                    trust_create,
                ))
                .await?;
                if !npm {
                    return Ok(result);
                }
                if approval.lock.interrupted
                    && crate::approvals::interrupted_expiry(&result, linked, failure.as_deref())
                {
                    self.approval_message("Approval expired during lock. Requesting a fresh link.");
                    continue;
                }
                match next_approval(&result, linked, failure.as_deref(), attempt)? {
                    Some(message) => self.approval_message(&message),
                    None => return Ok(result),
                }
                attempt += 1;
            }
        }
        .await;
        if npm {
            if let Some(browser) = self.browser.as_mut() {
                browser.close_approvals().await;
            }
        }
        #[cfg(target_os = "macos")]
        if let Some(tab) = approval.tab {
            tab.close().await;
        }
        outcome
    }

    async fn run_once(
        &mut self,
        command: &CommandSpec,
        cwd: &Path,
        env: &BTreeMap<String, String>,
        mirror: bool,
        approval: &mut ApprovalSession,
        trust_create: bool,
    ) -> Result<(CommandOutput, bool, Option<String>)> {
        let npm = matches!(command.program.as_str(), "npm" | "npx");
        let (sender, mut urls) = mpsc::unbounded_channel();
        let (stop, cancel) = oneshot::channel();
        let (finished, mut done) = watch::channel(false);
        let automate = npm && self.options.open_with.is_none();
        let monitor = automate && !self.options.no_browser;
        let command = run_interactive_controlled(
            command,
            cwd,
            env,
            mirror,
            Some(sender),
            npm,
            npm,
            npm.then_some(ApprovalControl {
                stop: Some(cancel),
                finished,
                trust_create,
            }),
        );
        let mut delivery_error = None;
        let follow_links = async {
            let mut linked = false;
            let mut next = urls.recv().await;
            while let Some((url, kind)) = next {
                linked = true;
                self.approval_message(&approval_deadline(
                    kind,
                    time::OffsetDateTime::now_local()
                        .unwrap_or_else(|_| time::OffsetDateTime::now_utc())
                        .time(),
                ));
                if kind == LinkKind::Approve {
                    self.approval_message(TWO_FACTOR_HINT);
                }
                #[cfg(target_os = "macos")]
                if npm
                    && !self.options.no_browser
                    && self.options.browser == super::BrowserMode::Default
                    && !*done.borrow()
                {
                    if let Some(app) = self.options.open_with {
                        if let Some(tab) =
                            crate::native_browser::NativeTab::navigate(&mut approval.tab, app, &url)
                                .await
                        {
                            tokio::select! {
                                biased;
                                _ = done.wait_for(|finished| *finished) => {}
                                link = urls.recv() => {
                                    next = link;
                                    continue;
                                }
                                failure = tab.watch(crate::approvals::APPROVAL_WINDOW, &mut approval.lock) => {
                                    if let Some(failure) = failure {
                                        let _ = stop.send(());
                                        return (linked, Some(failure));
                                    }
                                }
                            }
                            next = urls.recv().await;
                            continue;
                        }
                    }
                }
                if !npm {
                    if self.open(&url, automate).await.is_err() {
                        eprintln!("warning: could not open browser link");
                    }
                } else if !monitor || !*done.borrow() {
                    if let Err(error) = self.deliver_approval(&url, automate, monitor).await {
                        if !*done.borrow() {
                            delivery_error = Some(error);
                            let _ = stop.send(());
                        }
                        return (linked, None);
                    }
                    if let Some(page) = self.browser.as_ref().filter(|_| monitor) {
                        tokio::select! {
                            biased;
                            _ = done.wait_for(|finished| *finished) => {}
                            link = urls.recv() => {
                                next = link;
                                continue;
                            }
                            failure = browser::watch(page, &mut approval.lock) => {
                                if failure == browser::DISCONNECTED {
                                    delivery_error = Some(ApprovalOpenFailure(browser::DISCONNECTED));
                                }
                                let _ = stop.send(());
                                return (linked, Some(failure));
                            }
                        }
                    }
                }
                next = urls.recv().await;
            }
            (linked, None)
        };
        let (result, (linked, failure)) = tokio::join!(command, follow_links);
        if let Some(error) = delivery_error {
            return Err(error.into());
        }
        Ok((result?, linked, failure))
    }
}

#[cfg(test)]
mod tests {
    use super::{delivered, no_publishers, ApprovalOpenFailure};

    #[test]
    fn verify_approval_destination_and_empty_trust() {
        let url = "https://www.npmjs.com/auth/cli/private";
        assert!(delivered(url, url));
        assert!(delivered(
            url,
            "https://www.npmjs.com/login?next=%2Fauth%2Fcli%2Fprivate"
        ));
        for other in [
            "about:blank",
            "https://www.npmjs.com/login",
            "https://example.org/auth/cli/private",
        ] {
            assert!(!delivered(url, other));
        }
        assert!(!ApprovalOpenFailure("target disconnected")
            .to_string()
            .contains("private"));
        assert!(no_publishers(
            "No trust configurations found for package (sample)"
        ));
        assert!(!no_publishers("type: github"));
        assert!(!no_publishers(""));
    }
}
