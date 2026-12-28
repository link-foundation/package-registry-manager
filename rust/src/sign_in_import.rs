//! Only explicit imports inspect registry cookies. Credential selection stays in the native picker.
use anyhow::Result;
use browser_commander::{
    browser_ids, list_browser_profiles, read_browser_cookies, BrowserCookieReadOptions,
    BrowserProfile, BrowserProfileOptions,
};

use crate::browser_catalogue::catalogue_name;
use crate::model::Registry;

/// `--browser-import` values that pick the source browser for the user.
pub const IMPORT_CHOICES: [&str; 2] = ["default", "auto"];

/// Every browser in Browser Commander's public source catalogue.
#[must_use]
pub fn import_sources() -> Vec<&'static str> {
    browser_ids()
}

/// The domains whose cookies hold a registry's sign-in, or none.
#[must_use]
pub const fn sign_in_domains(registry: Registry) -> &'static [&'static str] {
    match registry {
        Registry::CratesIo => &["crates.io", "github.com"],
        Registry::Npm => &["npmjs.com"],
        Registry::PyPi => &["pypi.org", "github.com"],
        Registry::RubyGems => &["rubygems.org", "github.com"],
        Registry::NuGet => &["nuget.org", "login.microsoftonline.com"],
        Registry::Jsr => &["jsr.io", "github.com"],
        Registry::Packagist => &["packagist.org", "github.com"],
        Registry::DockerHub => &["docker.com", "docker.io"],
        Registry::MavenCentral => &["sonatype.com"],
        Registry::VsCodeMarketplace => &["dev.azure.com", "login.microsoftonline.com"],
        Registry::OpenVsx => &["open-vsx.org", "github.com"],
        Registry::ChromeWebStore => &["google.com"],
        _ => &[],
    }
}

/// The display name of a source browser.
#[must_use]
pub fn source_name(browser: &str) -> &str {
    catalogue_name(browser)
}

/// The source id of a default-browser display name, when it can be imported.
#[must_use]
pub fn source_id(display_name: &str) -> Option<&'static str> {
    import_sources()
        .into_iter()
        .find(|id| source_name(id) == display_name)
}

/// An installed browser profile that holds a sign-in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignInSource {
    pub browser: String,
    /// The profile name, or `None` for the browser's default profile.
    pub profile: Option<String>,
    /// How the question names the source.
    pub label: String,
    /// The sign-in domains it holds cookies for.
    pub domains: Vec<String>,
}

/// How [`find_sign_in_sources`] reaches the installed browsers; tests replace it.
pub trait CookieStores {
    /// The profiles of one browser.
    fn profiles(&self, browser: &str) -> Result<Vec<BrowserProfile>>;
    /// How many cookies a profile holds for `domain`; the values are dropped.
    fn count(&self, browser: &str, profile: &str, domain: &str) -> Result<usize>;
    /// Report metadata only; never include cookie values, passwords or filesystem data.
    fn diagnostic(&self, _evidence: serde_json::Value) {}
    /// Optional metadata supplied by a provider without migrating credentials.
    fn saved_logins(&self, _browser: &str, _profile: &str, _domains: &[&str]) -> Result<usize> {
        Ok(0)
    }
}

/// The installed browsers, read through Browser Commander without its cache.
pub struct InstalledBrowsers;

impl CookieStores for InstalledBrowsers {
    fn diagnostic(&self, evidence: serde_json::Value) {
        eprintln!("{}", serde_json::json!({"local_credential":evidence}));
    }

    fn profiles(&self, browser: &str) -> Result<Vec<BrowserProfile>> {
        list_browser_profiles(BrowserProfileOptions::default().browser(browser))
    }

    fn count(&self, browser: &str, profile: &str, domain: &str) -> Result<usize> {
        let mut options = BrowserCookieReadOptions::new(browser);
        options.profile = Some(profile.to_owned());
        options.domain_filter = Some(domain.to_owned());
        options.cache = false;
        options.ignore_decryption_errors = true;
        Ok(read_browser_cookies(options)?.len())
    }
}

/// Recognize denied Safari storage separately from an absent sign-in.
#[must_use]
pub fn safari_access_denied(browser: &str, message: &str) -> bool {
    browser == "safari"
        && [
            "eperm",
            "eacces",
            "operation not permitted",
            "permission denied",
        ]
        .iter()
        .any(|value| message.to_ascii_lowercase().contains(value))
}

fn report_store_error(browser: &str, error: &anyhow::Error, verbose: bool, reported: &mut bool) {
    if cfg!(target_os = "macos")
        && safari_access_denied(browser, &format!("{error:#}"))
        && !*reported
    {
        *reported = true;
        eprintln!("Safari sign-ins are unreadable: enable Full Disk Access for your terminal app in Privacy & Security, then restart the terminal app and retry.");
    } else if verbose {
        eprintln!("could not read {browser} sign-in data: {error:#}");
    }
}

/// Lists the installed browser profiles that hold cookies for any of
/// `domains`, the `preferred` (default) browser first. Cookie values are
/// discarded.
pub fn find_sign_in_sources(
    stores: &impl CookieStores,
    domains: &[&str],
    preferred: Option<&str>,
    verbose: bool,
) -> Vec<SignInSource> {
    let mut browsers = import_sources();
    browsers.sort_by_key(|browser| Some(*browser) != preferred);
    let mut found = Vec::new();
    let mut physical = std::collections::BTreeSet::new();
    let mut access_reported = false;
    for browser in browsers {
        let profiles = stores.profiles(browser).unwrap_or_else(|error| {
            report_store_error(browser, &error, verbose, &mut access_reported);
            Vec::new()
        });
        for profile in &profiles {
            let location =
                std::fs::canonicalize(&profile.path).unwrap_or_else(|_| profile.path.clone());
            if !physical.insert(location) {
                continue;
            }
            if let Some(error) = &profile.error {
                report_store_error(
                    browser,
                    &anyhow::anyhow!(error.clone()),
                    verbose,
                    &mut access_reported,
                );
                continue;
            }
            let mut unreadable = false;
            let matched: Vec<String> = domains
                .iter()
                .filter(
                    |domain| match stores.count(browser, &profile.name, domain) {
                        Ok(count) => count > 0,
                        Err(error) => {
                            unreadable = true;
                            report_store_error(browser, &error, verbose, &mut access_reported);
                            false
                        }
                    },
                )
                .map(|domain| (*domain).to_owned())
                .collect();
            if verbose {
                stores.diagnostic(serde_json::json!({"browser":browser,"profile":"***","cookies":if unreadable {"unreadable"} else if matched.is_empty() {"not-found"} else {"present"},"passkey_presence":"unknown","provider_availability":"unknown","passkey_export":"unsupported","authentication":"not-yet-verified"}));
            }
            if matched.is_empty() {
                continue;
            }
            let name = if profile.display_name.is_empty() {
                &profile.name
            } else {
                &profile.display_name
            };
            let label = if profiles.len() > 1 {
                format!("{} ({name})", source_name(browser))
            } else {
                source_name(browser).to_owned()
            };
            found.push(SignInSource {
                browser: browser.to_owned(),
                profile: Some(profile.name.clone()),
                label,
                domains: matched,
            });
        }
    }
    found
}

/// Discover domain-scoped saved logins when no cookie source was found.
pub fn find_saved_login_sources(
    stores: &impl CookieStores,
    domains: &[&str],
    preferred: Option<&str>,
    verbose: bool,
) -> Vec<SignInSource> {
    let mut browsers = import_sources();
    browsers.sort_by_key(|browser| Some(*browser) != preferred);
    let mut found = Vec::new();
    let mut installed = Vec::new();
    let mut physical = std::collections::BTreeSet::new();
    for browser in browsers {
        let profiles = stores.profiles(browser).unwrap_or_default();
        if !profiles.is_empty() {
            installed.push(source_name(browser));
        }
        for profile in profiles {
            let location =
                std::fs::canonicalize(&profile.path).unwrap_or_else(|_| profile.path.clone());
            if !physical.insert(location) {
                continue;
            }
            let saved = stores.saved_logins(browser, &profile.name, domains);
            if verbose {
                stores.diagnostic(serde_json::json!({"browser":browser,"profile":"***","saved_passwords":match &saved {Ok(count) if *count > 0 => "present", Ok(_) => "unknown", Err(_) => "unreadable"},"passkey_presence":"unknown","provider_availability":"unknown","passkey_export":"unsupported","authentication":"not-yet-verified"}));
            }
            match saved {
                Ok(count) if count > 0 => found.push(SignInSource {
                    browser: browser.to_owned(),
                    profile: Some(profile.name),
                    label: source_name(browser).to_owned(),
                    domains: domains.iter().map(|domain| (*domain).to_owned()).collect(),
                }),
                Err(_) if verbose => eprintln!(
                    "saved-login import unavailable from {}",
                    source_name(browser)
                ),
                _ => {}
            }
        }
    }
    if found.is_empty() {
        eprintln!(
            "Use native AutoFill for {} in {}. Credential presence is unknown.",
            domains.join(", "),
            if installed.is_empty() {
                "installed browsers".to_owned()
            } else {
                installed.join(", ")
            }
        );
    }
    found
}

/// The default browser as the only source, for `--browser-import default`.
#[must_use]
pub fn default_sources(preferred: Option<&str>, domains: &[&str]) -> Vec<SignInSource> {
    preferred
        .map(|browser| SignInSource {
            browser: browser.to_owned(),
            profile: None,
            label: source_name(browser).to_owned(),
            domains: domains.iter().map(|domain| (*domain).to_owned()).collect(),
        })
        .into_iter()
        .collect()
}

/// Enumerate only profile metadata before choosing a default-browser import.
pub fn default_profiles(
    stores: &impl CookieStores,
    preferred: Option<&str>,
    domains: &[&str],
) -> Result<Vec<SignInSource>> {
    let browser = preferred.ok_or_else(|| anyhow::anyhow!(default_unreadable()))?;
    let profiles = stores
        .profiles(browser)
        .map_err(|_| anyhow::anyhow!(default_unreadable()))?;
    Ok(profiles
        .into_iter()
        .map(|profile| SignInSource {
            browser: browser.to_owned(),
            profile: Some(profile.name),
            label: source_name(browser).to_owned(),
            domains: domains.iter().map(|domain| (*domain).to_owned()).collect(),
        })
        .collect())
}

/// Asks once which installed browser's sign-in to import, the default browser
/// first; `auto` takes it without asking. Returns the chosen source, if any.
pub fn choose_sign_in_source(
    sources: Vec<SignInSource>,
    domains: &[&str],
    ask: impl FnOnce(&str) -> Result<String>,
    auto: bool,
) -> Result<Option<SignInSource>> {
    let Some(first) = sources.first() else {
        return Ok(None);
    };
    let question = format!(
        "Import your {} sign-in from {} into the automated profile?",
        domains.join(" / "),
        first.label
    );
    if auto && sources.len() > 1 {
        return Ok(None);
    }
    if auto {
        eprintln!("  {question} yes (--browser-import auto)");
        return Ok(sources.into_iter().next());
    }
    if sources.len() > 1 {
        for (index, source) in sources.iter().enumerate() {
            eprintln!(
                "  {}. {} ({})",
                index + 1,
                source.label,
                source.domains.join(", ")
            );
        }
    }
    let choices = if sources.len() > 1 {
        format!("[cancel/1-{}]", sources.len())
    } else {
        "[Y/n]".to_owned()
    };
    let answer = ask(&format!("{question} {choices} "))?;
    let answer = answer.trim();
    if matches!(answer.to_ascii_lowercase().as_str(), "n" | "no") {
        return Ok(None);
    }
    if sources.len() == 1 && matches!(answer.to_ascii_lowercase().as_str(), "y" | "yes") {
        return Ok(sources.into_iter().next());
    }
    let Some(index) = answer
        .parse::<usize>()
        .ok()
        .filter(|index| (1..=sources.len()).contains(index))
    else {
        return Ok(None);
    };
    Ok(sources.into_iter().nth(index - 1))
}

/// The error of `--browser-import default` when the default browser is unknown.
#[must_use]
pub fn default_unreadable() -> String {
    format!(
        "--browser-import default: the default browser is unknown or cannot be imported (Browser Commander sources: {})",
        import_sources().join(", ")
    )
}

/// Domain filtering follows the selected `NuGet` federation route.
#[must_use]
pub fn nuget_sign_in_domains(route: &str) -> &'static [&'static str] {
    match route {
        "auto" => &[
            "nuget.org",
            "login.microsoftonline.com",
            "login.live.com",
            "login.microsoft.com",
        ],
        "personal" => &["nuget.org", "login.live.com", "login.microsoft.com"],
        "github" => &["nuget.org", "github.com"],
        _ => &["nuget.org", "login.microsoftonline.com"],
    }
}

/// A checkpoint must stop the entire batch after browser cleanup.
#[derive(Debug)]
pub struct SelectionRequired(pub String);
impl std::fmt::Display for SelectionRequired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("selection_required")
    }
}
impl std::error::Error for SelectionRequired {}

pub(crate) struct ProfileAttempt {
    pub source: crate::browser_options::ImportSource,
    candidates: Vec<SignInSource>,
}

impl ProfileAttempt {
    pub const fn named(source: crate::browser_options::ImportSource) -> Self {
        Self {
            source,
            candidates: Vec::new(),
        }
    }

    pub fn failure(&self, domains: &[&str]) -> anyhow::Error {
        if self.candidates.len() > 1 {
            if let Err(error) = profile_index(&self.candidates, domains, true) {
                return error;
            }
        }
        anyhow::anyhow!("Selected session could not be verified. Choose another source explicitly.")
    }
}

pub(crate) fn select_profile(
    mut sources: Vec<SignInSource>,
    domains: &[&str],
) -> Result<Option<ProfileAttempt>> {
    if sources.len() > 1 || std::env::var_os("PRM_SIGN_IN_CHOICE").is_some() {
        let index = profile_index(&sources, domains, false)?;
        // Keep the selected profile first for failure reporting only.
        sources.swap(0, index);
    }
    let Some(selected) = sources.first() else {
        return Ok(None);
    };
    Ok(Some(ProfileAttempt {
        source: crate::browser_options::ImportSource {
            browser: selected.browser.clone(),
            profile: selected.profile.clone(),
        },
        candidates: sources,
    }))
}

fn profile_index(sources: &[SignInSource], domains: &[&str], failed: bool) -> Result<usize> {
    let script = concat!(
        include_str!("account-choice.mjs"),
        r"
const [failed,registry,...args]=process.argv.slice(1);
const sources=JSON.parse(process.env.PRM_CHOICE_PROFILES);
try { console.log(sources.indexOf(selectAccount(sources,registry,'profile',args,failed==='true'?sources[0]:undefined))); }
catch(error){
 if(!error.selection)throw error;
 console.log(JSON.stringify(error.selection));
 process.exitCode=4;
}
"
    );
    let profiles: Vec<_> = sources
        .iter()
        .map(|source| serde_json::json!({"browser":source.browser,"profile":source.profile}))
        .collect();
    let result = std::process::Command::new("node")
        .env("PRM_CHOICE_PROFILES", serde_json::to_string(&profiles)?)
        .args([
            "--input-type=module",
            "-e",
            script,
            "--",
            &failed.to_string(),
            &domains.join(","),
        ])
        .args(std::env::args_os().skip(1))
        .output()?;
    let output = String::from_utf8(result.stdout)?;
    if result.status.code() == Some(4) {
        return Err(SelectionRequired(output).into());
    }
    anyhow::ensure!(result.status.success(), "Cannot revalidate browser profile");
    let index = output.trim().parse::<usize>()?;
    anyhow::ensure!(index < sources.len(), "Browser profile missing");
    Ok(index)
}
