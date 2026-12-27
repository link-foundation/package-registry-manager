//! Choose a passkey, then GitHub sign-in where available, then browser autofill.
use crate::{automation::Automation, sign_in_import::sign_in_domains, Registry};
use serde::Deserialize;
use std::time::{Duration, Instant};

const DOM: &str = include_str!("sign-in-strategy-dom.js");
const FOCUS: &str = include_str!("focus-sign-in-dom.js");

fn supports_github(registry: Registry, route: &str) -> bool {
    match registry {
        Registry::Npm
        | Registry::PyPi
        | Registry::CratesIo
        | Registry::Packagist
        | Registry::RubyGems
        | Registry::Jsr
        | Registry::OpenVsx => true,
        Registry::NuGet => route == "github",
        _ => false,
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Strategy {
    Passkey,
    Github,
}

impl Strategy {
    const fn wait(self) -> Duration {
        Duration::from_secs(match self {
            Self::Passkey => 8,
            Self::Github => 5,
        })
    }

    const fn selector(self) -> &'static str {
        match self {
            Self::Passkey => r#"[data-prm-sign-in-strategy="passkey"]"#,
            Self::Github => r#"[data-prm-sign-in-strategy="github"]"#,
        }
    }

    const fn message(self) -> &'static str {
        match self {
            Self::Passkey => "  Trying the browser's passkey sign-in first; complete Touch ID or the security key if prompted.",
            Self::Github => "  No passkey completed; trying the GitHub sign-in instead of the password form.",
        }
    }
}

#[derive(Deserialize)]
struct Snapshot {
    url: String,
    passkey: Option<String>,
    github: Option<String>,
    form: bool,
}

#[derive(Default)]
pub struct SignIn {
    url: String,
    next: usize,
    waiting: Option<Instant>,
    focused: bool,
    logged: Vec<Strategy>,
}

impl SignIn {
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
        if self.waiting.is_some_and(|until| now < until) {
            return None;
        }
        self.waiting = None;
        for (strategy, candidate) in [
            (Strategy::Passkey, &state.passkey),
            (Strategy::Github, &state.github),
        ]
        .into_iter()
        .skip(self.next)
        {
            self.next += 1;
            if candidate.as_deref() == Some(strategy.selector()) {
                self.waiting = Some(now + strategy.wait());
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
        let script = DOM.replace("__PRM_GITHUB__", if github { "true" } else { "false" });
        let domains = serde_json::json!(domains);
        let allowed = format!("location.protocol === 'https:' && {domains}.some(domain => location.hostname === domain || location.hostname.endsWith('.' + domain)) && (document.querySelector('input[type=password]') || /(?:^|\\/)(?:login|sign[_-]?in|session|sso|oauth|auth|logon)(?:[\\/._-]|$)/i.test(location.pathname))");
        let script = format!("({allowed}) ? {script} : null");
        let Some(state) = page
            .evaluate(&script)
            .await
            .ok()
            .and_then(|value| serde_json::from_value::<Snapshot>(value).ok())
        else {
            return;
        };
        if let Some(strategy) = self.choose(&state, Instant::now()) {
            if !self.logged.contains(&strategy) {
                self.logged.push(strategy);
                eprintln!("{}", strategy.message());
            }
            let _ = page.click(strategy.selector()).await;
        } else if self.waiting.is_none() && state.form && !self.focused {
            self.focused = true;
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
    fn prefers_passkey_then_github_then_the_existing_form() {
        let mut sign_in = SignIn::default();
        let mut state = Snapshot {
            url: "https://pypi.org/account/login/".into(),
            passkey: Some(Strategy::Passkey.selector().into()),
            github: Some(Strategy::Github.selector().into()),
            form: true,
        };
        let start = Instant::now();
        assert_eq!(sign_in.choose(&state, start), Some(Strategy::Passkey));
        assert_eq!(sign_in.choose(&state, start + Duration::from_secs(2)), None);
        assert_eq!(
            sign_in.choose(&state, start + Duration::from_secs(8)),
            Some(Strategy::Github)
        );
        assert_eq!(
            sign_in.choose(&state, start + Duration::from_secs(13)),
            None
        );
        assert!(sign_in.waiting.is_none());
        state.url = "https://github.com/login".into();
        assert_eq!(
            sign_in.choose(&state, start + Duration::from_secs(14)),
            Some(Strategy::Passkey)
        );
        assert!(supports_github(Registry::Npm, "work"));
        assert!(supports_github(Registry::NuGet, "github"));
        assert!(!supports_github(Registry::NuGet, "work"));
    }
}
