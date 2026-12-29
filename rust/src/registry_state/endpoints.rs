//! Registry URL construction and per-session overrides.
use std::collections::BTreeMap;
use std::fmt::Write as _;

use crate::model::{Package, Registry};

const fn endpoint_default(registry: Registry) -> Option<(&'static str, &'static str)> {
    match registry {
        Registry::MavenCentral => Some((
            "PACKAGE_REGISTRY_MANAGER_MAVEN_API",
            "https://repo.maven.apache.org/maven2",
        )),
        Registry::GoModules => Some((
            "PACKAGE_REGISTRY_MANAGER_GO_PROXY",
            "https://proxy.golang.org",
        )),
        Registry::Packagist => Some((
            "PACKAGE_REGISTRY_MANAGER_PACKAGIST_API",
            "https://repo.packagist.org",
        )),
        Registry::Npm => Some((
            "PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY",
            "https://registry.npmjs.org",
        )),
        Registry::CratesIo => Some((
            "PACKAGE_REGISTRY_MANAGER_CRATES_IO_API",
            "https://crates.io/api/v1",
        )),
        Registry::PyPi => Some(("PACKAGE_REGISTRY_MANAGER_PYPI_API", "https://pypi.org")),
        Registry::DockerHub => Some((
            "PACKAGE_REGISTRY_MANAGER_DOCKER_HUB_API",
            "https://hub.docker.com/v2",
        )),
        Registry::NuGet => Some((
            "PACKAGE_REGISTRY_MANAGER_NUGET_API",
            "https://api.nuget.org/v3-flatcontainer",
        )),
        Registry::RubyGems => Some((
            "PACKAGE_REGISTRY_MANAGER_RUBYGEMS_API",
            "https://rubygems.org/api/v1",
        )),
        Registry::Jsr => Some(("PACKAGE_REGISTRY_MANAGER_JSR_API", "https://jsr.io")),
        _ => None,
    }
}

/// Registry API base URLs, overridable through `PACKAGE_REGISTRY_MANAGER_*`
/// environment variables for tests and mirrors.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Endpoints {
    overrides: BTreeMap<String, String>,
}

impl Endpoints {
    /// Read overrides from the process environment.
    #[must_use]
    pub fn from_env() -> Self {
        Self {
            overrides: Registry::ALL
                .iter()
                .filter_map(|registry| endpoint_default(*registry))
                .filter_map(|(variable, _)| {
                    std::env::var(variable)
                        .ok()
                        .map(|value| (variable.to_owned(), value))
                })
                .collect(),
        }
    }

    /// Override one environment variable, such as `PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY`.
    #[must_use]
    pub fn with(mut self, variable: &str, value: &str) -> Self {
        self.overrides.insert(variable.to_owned(), value.to_owned());
        self
    }

    /// Return the API base URL of a registry without a trailing slash.
    #[must_use]
    pub fn base(&self, registry: Registry) -> Option<String> {
        let (variable, fallback) = endpoint_default(registry)?;
        let value = self
            .overrides
            .get(variable)
            .filter(|value| !value.is_empty())
            .map_or(fallback, String::as_str);
        Some(value.trim_end_matches('/').to_owned())
    }

    /// A non-registry base URL, such as Maven Central search: an override
    /// from [`Endpoints::with`], then the environment, then `fallback`.
    #[must_use]
    pub fn named(&self, variable: &str, fallback: &str) -> String {
        self.overrides
            .get(variable)
            .cloned()
            .or_else(|| std::env::var(variable).ok())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| fallback.to_owned())
            .trim_end_matches('/')
            .to_owned()
    }

    /// Return the public URL that answers whether a package exists.
    #[must_use]
    pub fn state_url(&self, package: &Package) -> Option<String> {
        let base = self.base(package.registry)?;
        let name = &package.name;
        Some(match package.registry {
            Registry::MavenCentral => format!(
                "{base}/{}/maven-metadata.xml",
                name.replace(['.', ':'], "/")
            ),
            Registry::GoModules => format!("{base}/{name}/@v/list"),
            Registry::Packagist => format!("{base}/p2/{name}.json"),
            Registry::Npm => format!("{base}/{}/latest", npm_name(name)),
            Registry::CratesIo => format!("{base}/crates/{}", encode_uri_component(name)),
            Registry::PyPi => format!("{base}/pypi/{}/json", encode_uri_component(name)),
            Registry::NuGet => format!(
                "{base}/{}/index.json",
                encode_uri_component(&name.to_lowercase())
            ),
            Registry::RubyGems => format!("{base}/gems/{}.json", encode_uri_component(name)),
            Registry::Jsr => format!(
                "{base}/{}/meta.json",
                name.split('/')
                    .map(|part| part.strip_prefix('@').map_or_else(
                        || encode_uri_component(part),
                        |scope| format!("@{}", encode_uri_component(scope))
                    ))
                    .collect::<Vec<_>>()
                    .join("/")
            ),
            _ => {
                let mut parts = name.split('/');
                let namespace = parts.next().unwrap_or_default();
                let repository = parts.next().unwrap_or("undefined");
                format!(
                    "{base}/namespaces/{}/repositories/{}",
                    encode_uri_component(namespace),
                    encode_uri_component(repository)
                )
            }
        })
    }
}

/// Encode like JavaScript `encodeURIComponent`.
#[must_use]
pub fn encode_uri_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

/// Encode an npm package name for a registry document URL.
#[must_use]
pub fn npm_name(name: &str) -> String {
    name.strip_prefix('@').map_or_else(
        || name.to_owned(),
        |rest| format!("@{}", encode_uri_component(rest)),
    )
}
