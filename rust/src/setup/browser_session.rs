//! Browser routing shared by login, approval, and publisher steps.
use super::{resolve_program, BrowserMode, Session};
use crate::browser::open_in_user_browser;
use crate::default_browser::{detect_default_browser, open_with_command};
use anyhow::{bail, Result};
use command_stream::StreamingRunner;
use std::time::Duration;

#[allow(clippy::future_not_send)]
impl Session<'_> {
    /// Observe a previously approved action without resubmitting it.
    pub(super) async fn wait_for_page(
        &mut self,
        script: &str,
        ready: impl Fn(&serde_json::Value) -> bool,
        message: &str,
        route: Option<&str>,
    ) -> Result<serde_json::Value> {
        self.observe_page(script, ready, message, route, false)
            .await
    }

    pub(super) async fn observe_page(
        &mut self,
        script: &str,
        ready: impl Fn(&serde_json::Value) -> bool,
        message: &str,
        route: Option<&str>,
        alternate: bool,
    ) -> Result<serde_json::Value> {
        let mut lock = crate::session_lock::ConsoleLock::default();
        let mut login = crate::sign_in_strategy::SignIn::new(
            self.options.verbose,
            &self.options.browser_options.channel,
        );
        login.skip_passkey = alternate;
        let registry = self.plan.registry;
        let interval = self.options.poll_interval;
        let mut deadline = tokio::time::Instant::now() + self.options.wait_timeout;
        let verbose = self.options.verbose;
        let page = self.automated().await?;
        let mut focused = false;
        let mut mfa = false;
        let mut persistence = false;
        loop {
            let paused = lock.wait(page.focus()).await;
            deadline += paused;
            login.pause(paused);
            let state = match page.evaluate(script).await {
                Ok(value) => value,
                Err(error) => {
                    let message = error.to_string().to_ascii_lowercase();
                    if ![
                        "execution context was destroyed",
                        "cannot find context with specified id",
                        "frame was detached",
                    ]
                    .iter()
                    .any(|marker| message.contains(marker))
                    {
                        return Err(error);
                    }
                    if tokio::time::Instant::now() >= deadline {
                        bail!("Browser navigation remains unverified");
                    }
                    tokio::time::sleep(interval).await;
                    continue;
                }
            };
            if state["persistence"] == true && !persistence {
                persistence = true;
                eprintln!("Choose No to avoid extending Microsoft sign-in.");
            }
            if state["mfa"] == true && !mfa {
                mfa = true;
                eprintln!("Complete verification in the browser. Do not send codes to the CLI.");
            }
            if ready(&state) {
                if verbose && route.is_some() && state["error"].is_null() {
                    eprintln!(
                        "{}",
                        serde_json::json!({"native_sign_in":{"state":"signed-in"}})
                    );
                }
                return Ok(state);
            }
            if tokio::time::Instant::now() >= deadline {
                bail!("browser action remains unverified");
            }
            if !focused {
                eprintln!("{message}");
                if route.is_none() {
                    page.focus().await;
                }
                focused = true;
            }
            if let Some(route) =
                route.filter(|_| state["mfa"] != true && state["persistence"] != true)
            {
                login.advance(page, registry, route).await;
                if login.cancelled {
                    bail!("Sign-in cancelled");
                }
            }
            tokio::time::sleep(interval).await;
        }
    }

    /// Open a URL in the default browser, or in the automation profile when
    /// `automate` is set (form filling) or `--browser automated` was chosen.
    pub(super) async fn open(&mut self, url: &str, automate: bool) -> Result<()> {
        if self.options.no_browser {
            println!("Open {url}");
            return Ok(());
        }
        if !automate && self.options.browser == BrowserMode::Default {
            let app = self.options.open_with;
            let label = self.default_browser_label();
            eprintln!("Opening browser page in {}", app.unwrap_or(&label));
            let opened = match app {
                Some(app) => self.open_with(url, app).await,
                None => open_in_user_browser(url).await,
            };
            if self.plan.registry == crate::model::Registry::Npm {
                return opened;
            }
            if opened.is_err() {
                eprintln!(
                    "warning: could not open {}",
                    app.unwrap_or("your default browser")
                );
            }
            return Ok(());
        }
        if self.plan.registry == crate::model::Registry::Npm {
            return self.visible_automated().await?.open_approval(url).await;
        }
        self.visible_automated().await?.goto(url).await
    }

    async fn open_with(&self, url: &str, app: &str) -> Result<()> {
        let command = open_with_command(url, app, std::env::consts::OS)?;
        if self.options.verbose {
            eprintln!("Opening browser with {}", command.program);
        }
        // Like the default browser's opener, a slow application keeps running.
        let opener = tokio::spawn(async move {
            StreamingRunner::from_argv(resolve_program(&command.program), &command.args)
                .collect()
                .await
        });
        match tokio::time::timeout(Duration::from_secs(5), opener).await {
            Err(_) => Ok(()),
            Ok(joined) => match joined?? {
                result if result.code == 0 => Ok(()),
                result => bail!("{app} exited with code {}", result.code),
            },
        }
    }

    /// Names the default browser once per run, so maintainers know where to
    /// look. Runs before npm starts, while no link is waiting to be opened.
    pub(super) async fn detect_default_browser(&mut self) {
        let options = self.options;
        if options.no_browser
            || options.open_with.is_some()
            || options.browser != BrowserMode::Default
        {
            return;
        }
        if !self.browser_detected {
            self.browser_name = detect_default_browser(options.verbose).await;
            self.browser_detected = true;
        }
    }

    fn default_browser_label(&self) -> String {
        self.browser_name.map_or_else(
            || "your default browser".to_owned(),
            |name| format!("{name}, your default browser"),
        )
    }
}
