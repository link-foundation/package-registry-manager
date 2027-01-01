//! Drive an explicitly selected macOS Chromium tab through Apple Events.
use crate::session_lock::{mac_command, ConsoleLock};
use reqwest::Url;
use serde::Deserialize;
use tokio::time::{sleep, Duration, Instant};

const BROWSERS: &[&str] = &[
    "Brave Browser",
    "Chromium",
    "Google Chrome",
    "Google Chrome Canary",
    "Google Chrome for Testing",
    "Microsoft Edge",
    "Vivaldi",
];
const HINT: &str = "Chrome does not allow JavaScript from Apple Events yet: enable View > Developer > Allow JavaScript from Apple Events once, and this sign-in is driven for you from then on.";
const STATE: &str = include_str!("npm-native-state.js");
const FOCUS: &str = include_str!("focus-sign-in-dom.js");
const PRESS: &str = include_str!("npm-native-click-dom.js");

fn approved_url(input: &str) -> Option<Url> {
    let url = Url::parse(input).ok()?;
    (url.scheme() == "https"
        && matches!(url.host_str(), Some("www.npmjs.com" | "npmjs.com"))
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && (url.path() == "/login"
            || url.path().starts_with("/login/")
            || url.path().starts_with("/auth/")))
    .then_some(url)
}

fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

pub struct NativeTab {
    app: &'static str,
    id: u64,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    webauthn: Option<String>,
    serial: Option<u64>,
    #[serde(default)]
    challenge: bool,
    interactive: Option<bool>,
    failure: String,
    #[serde(default)]
    dismissed: bool,
    key: bool,
    submit: bool,
    filled: bool,
    cooldown: Option<bool>,
    password_box: Option<serde::de::IgnoredAny>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Action {
    Key,
    Cooldown,
    Submit,
    Focus,
}

#[derive(Default)]
struct Progress {
    requested_key: bool,
    submitted: bool,
    focused: bool,
}

impl Progress {
    fn next(&self, state: &State) -> Option<Action> {
        if self.requested_key {
            None
        } else if state.key {
            Some(Action::Key)
        } else if state.cooldown == Some(false) {
            Some(Action::Cooldown)
        } else if state.submit && state.filled && !self.submitted {
            Some(Action::Submit)
        } else if state.password_box.is_some() && !self.focused {
            Some(Action::Focus)
        } else {
            None
        }
    }
}

impl NativeTab {
    pub async fn open(app: &str, input: &str) -> Option<Self> {
        let app = *BROWSERS.iter().find(|browser| **browser == app)?;
        let url = approved_url(input)?;
        let source = format!(
            "tell application {}\n             if (count of windows) is 0 then\n               make new window\n               set openedTab to active tab of front window\n               set URL of openedTab to {}\n             else\n               tell front window to set openedTab to (make new tab at end of tabs with properties {{URL:{}}})\n             end if\n             return id of openedTab\n             end tell",
            quoted(app),
            quoted(url.as_str()),
            quoted(url.as_str()),
        );
        let output = mac_command("osascript", &["-e", &source]).await?;
        output.status.success().then_some(())?;
        let id = std::str::from_utf8(&output.stdout)
            .ok()?
            .trim()
            .parse()
            .ok()?;
        Some(Self { app, id })
    }

    /// Replace only a positively missing tab. A failed Apple Event does not
    /// authorize closing another window or searching by the approval URL.
    pub async fn navigate<'a>(
        slot: &'a mut Option<Self>,
        app: &str,
        input: &str,
    ) -> Option<&'a Self> {
        let url = approved_url(input)?;
        if let Some(tab) = slot.as_ref() {
            let source = tab.tab_script(&format!(
                "set URL of targetTab to {}\nreturn id of targetTab",
                quoted(url.as_str())
            ));
            let output = mac_command("osascript", &["-e", &source]).await?;
            output.status.success().then_some(())?;
            let value = std::str::from_utf8(&output.stdout).ok()?.trim();
            if value != "PRM_NO_TAB" {
                return slot
                    .as_ref()
                    .filter(|owned| value.parse::<u64>().ok() == Some(owned.id));
            }
        }
        *slot = Self::open(app, input).await;
        slot.as_ref()
    }

    fn tab_script(&self, action: &str) -> String {
        format!(
            "tell application {}\n             repeat with targetWindow in windows\n               repeat with tabIndex from 1 to count of tabs of targetWindow\n                 set targetTab to tab tabIndex of targetWindow\n                 if id of targetTab is {} then\n                   {}\n                 end if\n               end repeat\n             end repeat\n             return \"PRM_NO_TAB\"\n             end tell",
            quoted(self.app),
            self.id,
            action,
        )
    }

    pub async fn close(&self) {
        let source = self.tab_script("close targetTab\nreturn \"PRM_CLOSED\"");
        let _ = mac_command("osascript", &["-e", &source]).await;
    }

    async fn evaluate(&self, script: &str) -> Result<Option<String>, ()> {
        let action = format!(
            "set pageURL to URL of targetTab\n             if pageURL starts with \"https://www.npmjs.com/\" or pageURL starts with \"https://npmjs.com/\" then\n               return execute targetTab javascript {}\n             end if\n             return \"PRM_NOT_NPM\"",
            quoted(script),
        );
        let source = self.tab_script(&action);
        let Some(output) = mac_command("osascript", &["-e", &source]).await else {
            return Ok(None);
        };
        if !output.status.success() {
            let error = String::from_utf8_lossy(&output.stderr);
            if error.contains("JavaScript from Apple Events")
                || error.contains("Executing JavaScript through AppleScript is turned off")
                || error.contains("Not authorized to send Apple events")
            {
                return Err(());
            }
            return Ok(None);
        }
        let output = String::from_utf8_lossy(&output.stdout);
        let value = output.trim();
        Ok((!value.starts_with("PRM_")).then(|| value.to_owned()))
    }

    /// Return a retry reason, or leave the opened tab available for manual approval.
    pub async fn watch(&self, window: Duration, lock: &mut ConsoleLock) -> Option<String> {
        let mut deadline = Instant::now() + window;

        let mut progress = Progress::default();
        let mut check = crate::approvals::browser::HumanCheck::default();
        let mut prompt = crate::approvals::browser::Prompt::default();
        loop {
            let paused = lock.wait(async {}).await;
            deadline += paused;
            let started = Instant::now();
            match self.evaluate(STATE).await {
                Err(()) => {
                    eprintln!("  {HINT}");
                    return None;
                }
                Ok(Some(value)) => {
                    if let Ok(state) = serde_json::from_str::<State>(&value) {
                        if check.observe(state.challenge, state.interactive, Instant::now()) {
                            let source = self.tab_script("set active tab index of targetWindow to tabIndex\nset index of targetWindow to 1\nactivate\nreturn 1");
                            let _ = mac_command("osascript", &["-e", &source]).await;
                        }
                        if state.challenge {
                            sleep(Duration::from_millis(500)).await;
                            deadline += started.elapsed();
                            continue;
                        }
                        if !state.failure.is_empty() {
                            if state.failure.contains("expired") {
                                crate::approvals::browser::expired();
                            }
                            return Some(state.failure);
                        }
                        if prompt.lifecycle(
                            &mut progress.requested_key,
                            state.webauthn.as_deref(),
                            state.serial,
                            state.key,
                        ) {
                            return Some("security key inactive. Resume when ready".into());
                        }
                        prompt
                            .observe(
                                &mut progress.requested_key,
                                state.dismissed && state.webauthn.as_deref() != Some("active"),
                                crate::approvals::browser::focus_native_prompt,
                            )
                            .await;
                        if let Some(action) = progress.next(&state) {
                            self.step(action, &mut progress).await;
                        }
                    }
                }
                Ok(None) => {}
            }
            if Instant::now() >= deadline {
                crate::approvals::browser::expired();
                return Some("the browser approval deadline elapsed".to_owned());
            }
            sleep(Duration::from_millis(500)).await;
        }
    }

    async fn step(&self, action: Action, progress: &mut Progress) {
        let script = match action {
            Action::Focus => FOCUS.to_owned(),
            Action::Key => PRESS.replace("__PRM_ACTION__", "key"),
            Action::Cooldown => PRESS.replace("__PRM_ACTION__", "cooldown"),
            Action::Submit => PRESS.replace("__PRM_ACTION__", "submit"),
        };
        let outcome = self.evaluate(&script).await.ok().flatten();
        match (action, outcome.as_deref()) {
            (Action::Focus, Some("focused")) => {
                progress.focused = true;
                eprintln!("  Choose the browser's saved login if prompted.");
            }
            (Action::Key, None | Some("clicked")) => {
                progress.requested_key = true;
                crate::approvals::browser::requested();
            }
            (Action::Submit, Some("clicked")) => progress.submitted = true,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confines_apple_events_to_the_created_tab_and_npm_login_urls() {
        assert!(approved_url("https://www.npmjs.com/login/cli?token=sample").is_some());
        assert!(approved_url("https://npmjs.com/auth/cli/sample").is_some());
        for url in [
            "https://www.npmjs.com.invalid/login/cli",
            "https://www.npmjs.com:123/login/cli",
            "https://user@www.npmjs.com/login/cli",
            "https://www.npmjs.com/package/example",
            "http://www.npmjs.com/login/cli",
        ] {
            assert!(approved_url(url).is_none());
        }
        assert_eq!(quoted(r#"a"b\c"#), r#""a\"b\\c""#);
        let tab = NativeTab {
            app: "Google Chrome",
            id: 17,
        };
        assert!(tab
            .tab_script("close targetTab")
            .contains("if id of targetTab is 17"));
    }

    #[test]
    fn waits_for_browser_autofill_then_prefers_security_key() {
        let mut progress = Progress::default();
        let mut state: State = serde_json::from_str(
            r#"{"failure":"","key":false,"submit":true,"filled":false,"passwordBox":{"width":2}}"#,
        )
        .unwrap();
        assert_eq!(progress.next(&state), Some(Action::Focus));
        state.filled = true;
        assert_eq!(progress.next(&state), Some(Action::Submit));
        state.cooldown = Some(false);
        assert_eq!(progress.next(&state), Some(Action::Cooldown));
        state.key = true;
        assert_eq!(progress.next(&state), Some(Action::Key));
        progress.requested_key = true;
        assert_eq!(progress.next(&state), None);
    }
}
