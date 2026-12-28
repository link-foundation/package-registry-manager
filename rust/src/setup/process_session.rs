//! Interactive setup commands and npm approval retries.

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::Result;
use tokio::sync::{mpsc, oneshot, watch};

use super::Session;
use crate::approvals::{approval_deadline, browser, next_approval, LinkKind, TWO_FACTOR_HINT};
use crate::auth_urls::{
    node_options_with_shim, run_interactive_controlled, write_tty_shim, ApprovalControl,
    CommandOutput,
};
use crate::model::{CommandSpec, SetupStep};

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
            loop {
                if npm {
                    approval.lock.wait(async {}).await;
                    approval.lock.interrupted = false;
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
                if !monitor || !*done.borrow() {
                    if self.open(&url, automate).await.is_err() {
                        eprintln!("warning: could not open browser link");
                    } else if let Some(page) = self.browser.as_ref().filter(|_| monitor) {
                        tokio::select! {
                            biased;
                            _ = done.wait_for(|finished| *finished) => {}
                            link = urls.recv() => {
                                next = link;
                                continue;
                            }
                            failure = browser::watch(page, &mut approval.lock) => {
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
        Ok((result?, linked, failure))
    }
}
