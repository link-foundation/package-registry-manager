//! Choose a passkey, then native account entry, then GitHub.
use crate::{automation::Automation, sign_in_import::sign_in_domains, Registry};
use serde::Deserialize;
use std::time::{Duration, Instant};

const DOM: &str = include_str!("sign-in-strategy-dom.js");
const FOCUS: &str = include_str!("focus-sign-in-dom.js");

fn supports(registry: Registry, provider: &str) -> bool {
    static MATRIX: std::sync::LazyLock<serde_json::Value> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("sign-in-capabilities.json"))
            .expect("valid sign-in matrix")
    });
    MATRIX[provider]
        .as_array()
        .is_some_and(|entries| entries.contains(&serde_json::json!(registry)))
}
fn supports_github(registry: Registry, route: &str) -> bool {
    supports(registry, "github") || (registry == Registry::NuGet && route == "github")
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Strategy {
    Passkey,
    Microsoft,
    Github,
}

impl Strategy {
    const fn selector(self) -> &'static str {
        match self {
            Self::Passkey => r#"[data-prm-sign-in-strategy="passkey"]"#,
            Self::Microsoft => r#"[data-prm-sign-in-strategy="microsoft"]"#,
            Self::Github => r#"[data-prm-sign-in-strategy="github"]"#,
        }
    }

    const fn message(self) -> &'static str {
        match self {
            Self::Passkey => "  Trying the browser's passkey sign-in first; complete Touch ID or the security key if prompted.",
            Self::Microsoft=>"  Continuing to Microsoft in this tab.",Self::Github=>"  Continuing to GitHub for sign-in.",
        }
    }
}

#[derive(Deserialize)]
struct Snapshot {
    url: String,
    passkey: Option<String>,
    github: Option<String>,
    microsoft: Option<String>,
    #[serde(default)]
    cancelled: bool,
    #[serde(default)]
    unavailable: bool,
    form: bool,
}

#[derive(Default)]
pub struct SignIn {
    url: String,
    next: usize,
    diagnostic_channel: Option<String>,
    probed: std::collections::HashSet<String>,
    waiting: Option<Instant>,
    focused: bool,
    logged: Vec<Strategy>,
    pub(crate) cancelled: bool,
    pub(crate) skip_passkey: bool,
}

impl SignIn {
    pub(crate) fn new(verbose: bool, channel: &str) -> Self {
        Self {
            diagnostic_channel: verbose.then(|| channel.to_owned()),
            ..Self::default()
        }
    }

    async fn probe(&mut self, page: &Automation, url: &str, domains: &serde_json::Value) {
        let Ok(url) = reqwest::Url::parse(url) else {
            return;
        };
        if !self.probed.insert(url.origin().ascii_serialization()) {
            return;
        }
        let probe = include_str!("native-capabilities-dom.js")
            .replace("__PRM_DOMAINS__", &domains.to_string());
        let result = page.evaluate(&probe).await.unwrap_or_default();
        if result["state"] == "native-account-selection" {
            eprintln!("Choose the intended account in this browser tab or sign in manually. Waiting for sign-in.");
        }
        if let Some(channel) = &self.diagnostic_channel {
            let state = result["state"]
                .as_str()
                .filter(|state| {
                    matches!(
                        *state,
                        "available"
                            | "native-account-selection"
                            | "permission-required"
                            | "unsupported"
                    )
                })
                .unwrap_or("user-action-required");
            eprintln!(
                "{}",
                serde_json::json!({"native_sign_in":{"installed":crate::browser_catalogue::installed_description(),"configured":channel,"provider_availability":"unknown","credentials":"unknown","state":state,"conditional":result["conditional"]==true,"autofill":result["autofill"]==true}})
            );
        }
    }

    pub fn pause(&mut self, duration: Duration) {
        if let Some(waiting) = &mut self.waiting {
            *waiting += duration;
        }
    }

    fn choose(&mut self, state: &Snapshot, now: Instant) -> Option<Strategy> {
        if self.url != state.url {
            self.url.clone_from(&state.url);
            self.next = 0;
            self.waiting = None;
            self.focused = false;
        }
        if state.cancelled || (self.waiting.is_some() && !(self.next == 1 && state.unavailable)) {
            return None;
        }
        self.waiting = None;
        for (index, (strategy, candidate)) in [
            (Strategy::Passkey, &state.passkey),
            (Strategy::Microsoft, &state.microsoft),
            (Strategy::Github, &state.github),
        ]
        .into_iter()
        .enumerate()
        .skip(self.next)
        {
            if strategy == Strategy::Github && state.form {
                return None;
            }
            if strategy == Strategy::Passkey && (state.unavailable || self.skip_passkey) {
                continue;
            }
            if candidate.as_deref() == Some(strategy.selector()) {
                self.next = index + 1;
                self.waiting = Some(now);
                return Some(strategy);
            }
        }
        None
    }

    pub async fn advance(&mut self, page: &Automation, registry: Registry, route: &str) {
        let domains = if registry == Registry::NuGet {
            crate::sign_in_import::nuget_sign_in_domains(route)
        } else {
            sign_in_domains(registry)
        };
        if domains.is_empty() {
            return;
        }
        let github = supports_github(registry, route);
        let script = DOM
            .trim()
            .trim_end_matches(';')
            .replace(
                "__PRM_MICROSOFT__",
                if supports(registry, "microsoft") && route != "github" {
                    "true"
                } else {
                    "false"
                },
            )
            .replace("__PRM_GITHUB__", if github { "true" } else { "false" });
        let mut domains = domains.to_vec();
        if github && !domains.contains(&"github.com") {
            domains.push("github.com");
        }
        let domains = serde_json::json!(domains);
        let allowed = format!("location.protocol === 'https:' && !location.port && {domains}.some(domain => location.hostname === domain || (!domain.startsWith('login.') && location.hostname.endsWith('.' + domain))) && (document.querySelector('input[type=password],input[type=email],input[name=loginfmt],input[autocomplete=username]') || location.hostname === 'login.microsoftonline.com' || location.hostname === 'login.live.com' || location.hostname === 'login.microsoft.com' || /(?:^|\\/)(?:login|sign[_-]?in|session|sso|oauth|auth|logon)(?:[\\/._-]|$)/i.test(location.pathname))");
        let script = format!("({allowed}) ? {script} : null");
        let Some(state) = page
            .evaluate(&script)
            .await
            .ok()
            .and_then(|value| serde_json::from_value::<Snapshot>(value).ok())
        else {
            return;
        };
        if state.cancelled || self.cancelled {
            self.cancelled = true;
            return;
        }
        self.probe(page, &state.url, &domains).await;
        if let Some(strategy) = self.choose(&state, Instant::now()) {
            if !self.logged.contains(&strategy) {
                self.logged.push(strategy);
                eprintln!("{}", strategy.message());
            }
            let _ = page.click(strategy.selector()).await;
        } else if self.waiting.is_none() && state.form && !self.focused {
            self.focused = true;
            page.focus().await;
            let _ = page
                .evaluate(&format!("({allowed}) ? {FOCUS} : null"))
                .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_passkey_never_times_out_into_another_provider() {
        let mut sign_in = SignIn::default();
        let mut state = Snapshot {
            url: "https://pypi.org/account/login/".into(),
            passkey: Some(Strategy::Passkey.selector().into()),
            github: Some(Strategy::Github.selector().into()),
            microsoft: None,
            cancelled: false,
            unavailable: false,
            form: true,
        };
        let start = Instant::now();
        // Controls can arrive after the first observation on the same URL.
        let key = state.passkey.take();
        assert_eq!(sign_in.choose(&state, start), None);
        state.passkey = key;
        assert_eq!(sign_in.choose(&state, start), Some(Strategy::Passkey));
        assert_eq!(sign_in.choose(&state, start + Duration::from_secs(2)), None);
        assert_eq!(sign_in.choose(&state, start + Duration::from_secs(8)), None);
        state.unavailable = true;
        assert_eq!(
            sign_in.choose(&state, start + Duration::from_secs(13)),
            None
        );
        assert!(sign_in.waiting.is_none());
        state.unavailable = false;
        state.url = "https://github.com/login".into();
        assert_eq!(
            sign_in.choose(&state, start + Duration::from_secs(14)),
            Some(Strategy::Passkey)
        );
        assert!(supports_github(Registry::DockerHub, "work"));
        assert!(supports_github(Registry::Npm, "work"));
        assert!(supports_github(Registry::NuGet, "github"));
        assert!(!supports_github(Registry::NuGet, "work"));
    }
}
