use std::time::Duration;

use anyhow::Result;
use serde::Deserialize;
use tokio::time::{sleep, Instant};

use super::APPROVAL_WINDOW;
use crate::automation::Automation;
use crate::{session_lock::ConsoleLock, sign_in_strategy::SignIn, Registry};

pub const DISCONNECTED: &str = "target disconnected";
const COOLDOWN: &str = "#cooldownOptin_didOptForCooldown";
const KEY: &str = "[data-prm-npm-security-key]";

const STATE: &str = r##"(() => {
  const credentials = globalThis.navigator?.credentials;
  if (credentials && !globalThis.__prmKey && location.hostname === 'www.npmjs.com') {
    const tracker = { state: 'idle', serial: 0 };
    const get = credentials.get;
    try {
      credentials.get = function (...args) {
        if (!args[0]?.publicKey) return get.apply(this,args);
        const serial = ++tracker.serial;
        tracker.state = 'active';
        const finish = state => { if (tracker.serial === serial) tracker.state = state; };
        try {
          const result = get.apply(this,args);
          result.then(() => finish('completed'), () => finish('rejected'));
          return result;
        } catch (error) { finish('rejected'); throw error; }
      };
      globalThis.__prmKey = tracker;
    } catch { /* Observation is optional on locked-down browsers. */ }
  }

  if (location.protocol === 'chrome-error:') return { failure: 'the approval page could not load' };
  if (location.protocol !== 'https:' || !/(^|\.)npmjs\.com$/i.test(location.hostname)) return {};
  const text = document.body?.innerText ?? '';
  if (/(?:passkey|security key|webauthn|authentication).{0,60}(?:cancelled|canceled)/i.test(text)) return { failure: 'authentication cancelled' };
  const challengeText = document.body?.innerText ?? '';
  const interactive = /verify (?:that )?(?:you are|you're) (?:a )?human|enable javascript and cookies to continue/i.test(challengeText) ||
    Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"]')?.getClientRects?.().length);
  const challenge =
    ["iframe[src*=\"challenges.cloudflare.com\"]","#challenge-form","#challenge-stage","#cf-challenge-running","#cf-please-wait","#challenge-error-text","input[name=\"cf-turnstile-response\"]",".cf-browser-verification"].some((selector) => document.querySelector(selector)) ||
    /performing security verification|verif(?:y|ies|ying) (?:that )?(?:you are|you're) (?:a )?human|verif(?:y|ies|ying) you are not a bot|checking your browser|just a moment|enable javascript and cookies to continue|attention required/i.test(challengeText);
  if (challenge) return { challenge, interactive };
  if (/something went wrong/i.test(text)) return { failure: 'the approval page reported Something went wrong' };
  if (/\bexpired\b|\binvalid (?:approval|link|session)\b/i.test(text)) {
    return { failure: 'the approval page reported an expired or invalid link' };
  }
  const box = document.querySelector('#cooldownOptin_didOptForCooldown');
  const button = Array.from(document.querySelectorAll('button, input[type=submit], [role=button]')).find((candidate) =>
    /^(?:use|authenticate with|continue with|sign in with|log in with)\s+(?:a\s+|your\s+|this\s+)?(?:security key|passkey|touch id|device)$/i.test((candidate.innerText || candidate.value || candidate.getAttribute('aria-label') || '').trim()) &&
    !candidate.matches(':disabled') && candidate.getClientRects().length
  );
  for (const marked of document.querySelectorAll('[data-prm-npm-security-key]')) {
    if (marked !== button) marked.removeAttribute('data-prm-npm-security-key');
  }
  button?.setAttribute('data-prm-npm-security-key', '');
  return { cooldown: box ? box.checked : null, webauthn:globalThis.__prmKey?.state,serial:globalThis.__prmKey?.serial,dismissed: /(?:passkey|security key|webauthn|authentication).{0,60}(?:dismissed|failed to start|could not start|notallowederror)/i.test(text), key: Boolean(button) };
})()"##;

#[derive(Default, Deserialize)]
struct State {
    webauthn: Option<String>,
    serial: Option<u64>,
    cooldown: Option<bool>,
    #[serde(default)]
    key: bool,
    #[serde(default)]
    dismissed: bool,
    #[serde(default)]
    challenge: bool,
    interactive: Option<bool>,
    failure: Option<String>,
}

/// Per-link challenge transitions, independent of native prompt visibility.
#[derive(Default)]
pub(crate) struct HumanCheck {
    since: Option<Instant>,
    announced: bool,
}

impl HumanCheck {
    /// Return true only when the owned tab first needs attention.
    pub(crate) fn observe(
        &mut self,
        challenge: bool,
        interactive: Option<bool>,
        now: Instant,
    ) -> bool {
        if !challenge {
            if self.announced {
                eprintln!("  Human check passed; continuing.");
            }
            *self = Self::default();
        } else if interactive == Some(false) {
            self.since = None;
        } else if !self.announced
            && now.duration_since(*self.since.get_or_insert(now)) >= Duration::from_secs(3)
        {
            self.announced = true;
            eprintln!("  Cloudflare human check is showing; complete it in the browser window.");
            return true;
        }
        false
    }
}

#[derive(Default)]
#[allow(clippy::struct_excessive_bools)]
pub struct Prompt {
    seen: bool,
    serial: Option<(u64, bool)>,
    started: Option<Instant>,
    unavailable: bool,
    retried: bool,
    dismissed: bool,
}

#[cfg(target_os = "macos")]
pub async fn focus_native_prompt() -> Option<bool> {
    crate::session_lock::mac_command(
        "/usr/bin/osascript",
        &["-l", "JavaScript", "-e", include_str!("../npm-prompt.js")],
    )
    .await
    .and_then(|result| match result.stdout.trim_ascii() {
        b"raised" | b"visible" => Some(true),
        b"absent" => Some(false),
        _ => None,
    })
}

#[cfg(not(target_os = "macos"))]
fn focus_native_prompt() -> std::future::Ready<Option<bool>> {
    std::future::ready(None)
}

pub fn requested() {
    eprintln!("  Security key click attempted. Waiting for request evidence.");
}

pub fn expired() {
    eprintln!("  Security key approval expired. Resume with a fresh npm link.");
}

impl Prompt {
    pub fn lifecycle(
        &mut self,
        pending: &mut bool,
        status: Option<&str>,
        serial: Option<u64>,
        key: bool,
    ) -> bool {
        let serial = serial.map(|id| (id, status == Some("active")));
        let changed = self.serial != serial;
        self.serial = serial;
        if status == Some("active") {
            if changed {
                eprintln!("  Security key WebAuthn request active.");
            }
            *pending = true;
            self.started = None;
        } else if *pending && status == Some("rejected") && changed {
            eprintln!("  Security key request rejected.");
            if self.retried {
                return true;
            }
            *pending = false;
            self.retried = true;
            self.seen = false;
            self.started = None;
        } else if *pending
            && key
            && !self.seen
            && self.started.get_or_insert_with(Instant::now).elapsed() >= Duration::from_secs(30)
        {
            return true;
        }
        false
    }

    pub async fn observe<F: std::future::Future<Output = Option<bool>>>(
        &mut self,
        pending: &mut bool,
        dismissed: bool,
        focus: impl FnOnce() -> F,
    ) {
        if *pending && dismissed && !self.dismissed && !self.retried {
            *pending = false;
            self.retried = true;
            self.seen = false;
            self.unavailable = false;
        } else if *pending && !self.seen {
            let result = focus().await;
            self.seen = result == Some(true);
            if self.seen {
                eprintln!("  Security key prompt visible.");
                eprintln!("  Security key user approval pending.");
            } else if !self.unavailable {
                self.unavailable = true;
                if result == Some(false) {
                    eprintln!("  Security key native prompt absent at last check.");
                } else {
                    eprintln!("  Security key prompt visibility unavailable.");
                }
            }
        }
        self.dismissed = dismissed;
    }
}

trait ApprovalPage {
    async fn raise_tab(&self);
    async fn focus_prompt(&self) -> Option<bool>;
    async fn state(&self) -> State;
    async fn click(&self, selector: &str) -> Result<()>;
    async fn sign_in(&self, _strategy: &mut SignIn) {}
}

impl ApprovalPage for Automation {
    async fn raise_tab(&self) {
        self.focus().await;
    }
    async fn focus_prompt(&self) -> Option<bool> {
        focus_native_prompt().await
    }

    async fn state(&self) -> State {
        // A navigation can briefly destroy the evaluation context.
        for _ in 0..5 {
            if let Some(state) = self
                .evaluate(STATE)
                .await
                .ok()
                .and_then(|value| serde_json::from_value(value).ok())
            {
                return state;
            }
            sleep(Duration::from_millis(400)).await;
        }
        State {
            failure: Some(DISCONNECTED.to_owned()),
            ..State::default()
        }
    }

    async fn click(&self, selector: &str) -> Result<()> {
        self.click(selector).await
    }

    async fn sign_in(&self, strategy: &mut SignIn) {
        strategy.advance(self, Registry::Npm, "").await;
    }
}

pub async fn watch(page: &Automation, lock: &mut ConsoleLock) -> String {
    watch_page(page, lock, APPROVAL_WINDOW, Duration::from_millis(500)).await
}

#[allow(clippy::future_not_send)] // The watcher stays on the same task as the approval command.
async fn watch_page(
    page: &impl ApprovalPage,
    lock: &mut ConsoleLock,
    timeout: Duration,
    interval: Duration,
) -> String {
    let mut deadline = Instant::now() + timeout;
    let mut requested_key = false;
    let mut check = HumanCheck::default();
    let mut prompt = Prompt::default();

    let mut strategy = SignIn::default();
    loop {
        let paused = lock.wait(async {}).await;
        deadline += paused;
        strategy.pause(paused);
        let started = Instant::now();
        let state = page.state().await;
        if check.observe(state.challenge, state.interactive, Instant::now()) {
            page.raise_tab().await;
        }
        if state.challenge {
            sleep(interval).await;
            let spent = started.elapsed();
            deadline += spent;
            strategy.pause(spent);
            continue;
        }
        if let Some(failure) = state.failure {
            if failure.contains("expired") {
                expired();
            }
            return failure;
        }
        if prompt.lifecycle(
            &mut requested_key,
            state.webauthn.as_deref(),
            state.serial,
            state.key,
        ) {
            return "security key inactive. Resume when ready".into();
        }
        prompt
            .observe(
                &mut requested_key,
                state.dismissed && state.webauthn.as_deref() != Some("active"),
                || page.focus_prompt(),
            )
            .await;
        if !requested_key && state.cooldown == Some(false) {
            let _ = page.click(COOLDOWN).await;
        } else if !requested_key && state.key {
            // Navigation can interrupt the driver's acknowledgement after a click.
            requested_key = true;
            requested();
            let _ = page.click(KEY).await;
        } else if !requested_key && state.cooldown.is_none() {
            page.sign_in(&mut strategy).await;
            if strategy.cancelled {
                return "authentication cancelled".to_owned();
            }
        }
        if Instant::now() >= deadline {
            expired();
            return "the browser approval deadline elapsed".to_owned();
        }
        sleep(interval).await;
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::future::{ready, Future};

    use super::*;

    #[derive(Default)]
    struct Page {
        challenges: Cell<u8>,
        raises: Cell<usize>,
        box_clicks: Cell<usize>,
        after_key: Cell<usize>,
        probes: RefCell<Vec<usize>>,
        clicks: RefCell<Vec<String>>,
    }

    impl ApprovalPage for Page {
        fn raise_tab(&self) -> impl Future<Output = ()> {
            self.raises.set(self.raises.get() + 1);
            ready(())
        }

        fn focus_prompt(&self) -> impl Future<Output = Option<bool>> {
            self.probes.borrow_mut().push(self.after_key.get());
            ready(Some(self.after_key.get() == 2))
        }

        fn state(&self) -> impl Future<Output = State> {
            if self.challenges.get() > 0 {
                self.challenges.set(self.challenges.get() - 1);
                return ready(State {
                    challenge: true,
                    ..State::default()
                });
            }
            let mut state = State {
                cooldown: Some(self.box_clicks.get() >= 2),
                key: true,
                dismissed: false,
                challenge: false,
                failure: None,
                ..State::default()
            };
            if self.clicks.borrow().iter().any(|selector| selector == KEY) {
                self.after_key.set(self.after_key.get() + 1);
                if self.after_key.get() == 4 {
                    state.failure = Some("Something went wrong".to_owned());
                }
            }
            ready(state)
        }

        fn click(&self, selector: &str) -> impl Future<Output = Result<()>> {
            if selector == COOLDOWN {
                self.box_clicks.set(self.box_clicks.get() + 1);
            } else {
                assert_eq!(self.box_clicks.get(), 2);
            }
            self.clicks.borrow_mut().push(selector.to_owned());
            ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn only_a_new_dismissal_allows_one_retry_and_a_new_prompt() {
        let mut prompt = Prompt::default();
        let mut pending = true;
        prompt
            .observe(&mut pending, false, || ready(Some(true)))
            .await;
        assert!(prompt.seen && pending);
        prompt
            .observe(&mut pending, true, || ready(Some(false)))
            .await;
        assert!(!prompt.seen && !pending);

        pending = true;
        prompt
            .observe(&mut pending, true, || ready(Some(true)))
            .await;
        assert!(prompt.seen && pending);
        prompt
            .observe(&mut pending, false, || ready(Some(false)))
            .await;
        prompt
            .observe(&mut pending, true, || ready(Some(false)))
            .await;
        assert!(pending);
    }

    #[tokio::test]
    async fn passive_key_does_not_raise_tab() {
        let page = Page::default();
        watch_page(
            &page,
            &mut ConsoleLock::default(),
            Duration::from_secs(2),
            Duration::from_millis(1),
        )
        .await;
        assert_eq!(page.raises.get(), 0);
        assert_eq!(*page.probes.borrow(), [1, 2]);
    }

    #[test]
    fn only_persistent_interactive_checks_raise_the_tab() {
        let mut check = super::HumanCheck::default();
        let start = super::Instant::now();
        let at = |second| start + Duration::from_secs(second);
        assert!(!check.observe(true, Some(false), start));
        assert!(!check.observe(true, Some(false), at(5)));
        assert!(!check.observe(true, Some(true), at(6)));
        assert!(!check.observe(true, Some(true), at(8)));
        assert!(check.observe(true, Some(true), at(9)));
        assert!(!check.observe(true, Some(true), at(10)));
        assert!(!check.observe(false, None, at(11)));
        assert!(!check.observe(true, Some(true), at(12)));
        assert!(check.observe(true, Some(true), at(15)));
    }

    #[tokio::test]
    async fn npm_approval_clicks_once_after_readback_and_keeps_watching() {
        let page = Page::default();
        // The challenge alone outlasts the active budget.
        page.challenges.set(20);
        let failure = watch_page(
            &page,
            &mut ConsoleLock::default(),
            Duration::from_millis(300),
            Duration::from_millis(20),
        )
        .await;
        assert_eq!(failure, "Something went wrong");
        assert_eq!(page.raises.get(), 0);
        assert_eq!(*page.clicks.borrow(), [COOLDOWN, COOLDOWN, KEY]);
        // No probes before the click or after the second probe finds the dialog.
        assert_eq!(*page.probes.borrow(), [1, 2]);
    }
}
