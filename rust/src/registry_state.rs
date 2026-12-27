//! Public registry lookups: does a package exist, and does it use trusted publishing?

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, OnceCell};

use serde_json::{json, Value};

use crate::model::{Inspection, Package, PublisherIdentity, Registry};
use crate::repository_identity::{
    compare_repositories, identity_command, inspect_manifest_repositories, provenance_repositories,
    publisher_identities, resolve_repository, verify_publisher_settings,
};
use crate::tokens::{token_state, TokenState};

const USER_AGENT: &str =
    "package-registry-manager (+https://github.com/link-foundation/package-registry-manager)";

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

/// The result of fetching a registry document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lookup {
    /// The document exists.
    Found(Value),
    /// The registry answered 404.
    Missing,
    /// The state could not be determined.
    Unknown,
}

/// Registry state of one package; `None` means unknown.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PackageState {
    /// Version evidence independent of public name presence.
    pub audit: BTreeMap<String, Value>,
    /// HTTP status when existence could not be determined.
    pub registry_http_status: Option<u16>,
    /// Why owner-only publisher settings were not checked.
    pub publisher_settings_reason: Option<String>,
    /// Whether the package exists.
    pub exists: Option<bool>,
    /// Whether the latest release used trusted publishing.
    pub trusted: Option<bool>,
    /// Latest published version, when the registry reports it.
    pub version: Option<String>,
    /// Latest release source identities, independent of configured publishers.
    pub provenance_repositories: Vec<String>,
    /// Configured publishers when the public lookup is authenticated successfully.
    pub configured_publishers: Option<Vec<PublisherIdentity>>,
}

fn invalid_version_metadata(package: &Package, url: &str, reason: &str) -> BTreeMap<String, Value> {
    let mut audit = BTreeMap::from([
        ("registry_state_reason".into(), json!(reason)),
        ("registry_evidence_url".into(), json!(url)),
    ]);
    if package.version.is_some() {
        audit.insert("version_state".into(), json!("manifest-version-unknown"));
    }
    audit
}

type Document = (Result<Option<Vec<u8>>, String>, Option<u16>);
type PendingReads = Arc<Mutex<BTreeMap<String, Arc<OnceCell<Document>>>>>;

/// HTTP client for registry lookups.
#[derive(Debug, Clone)]
pub struct RegistryClient {
    pub(crate) client: reqwest::Client,
    endpoints: Endpoints,
    verbose: bool,
    reads: PendingReads,
    batch: bool,
}

impl RegistryClient {
    /// Create a client with a 10-second timeout.
    #[must_use]
    pub fn new(endpoints: Endpoints, verbose: bool) -> Self {
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_default();
        Self {
            client,
            reads: PendingReads::default(),
            batch: false,
            endpoints,
            verbose,
        }
    }

    /// The endpoints used to build lookup URLs.
    #[must_use]
    pub const fn endpoints(&self) -> &Endpoints {
        &self.endpoints
    }

    /// Whether lookups trace their requests.
    #[must_use]
    pub const fn verbose(&self) -> bool {
        self.verbose
    }

    /// Fetch a JSON document; 404 is `Missing`, anything else unexpected is `Unknown`.
    pub async fn get_json(&self, url: &str) -> Lookup {
        self.get_json_status(url).await.0
    }

    async fn get_json_status(&self, url: &str) -> (Lookup, Option<u16>) {
        let (result, status) = self
            .registry_document(url, "application/json", |body| {
                serde_json::from_slice(body).map_or(Lookup::Unknown, Lookup::Found)
            })
            .await;
        (
            result.map_or(Lookup::Unknown, |value| value.unwrap_or(Lookup::Missing)),
            status,
        )
    }

    /// Retry the full read, including interrupted response bodies. Only 404 is missing.
    pub(crate) async fn registry_document<T>(
        &self,
        url: &str,
        accept: &str,
        parse: fn(&[u8]) -> T,
    ) -> (Result<Option<T>, String>, Option<u16>) {
        let key = format!("{accept} {url}");
        let read = self
            .reads
            .lock()
            .await
            .entry(key.clone())
            .or_default()
            .clone();
        let (result, status) = read.get_or_init(|| self.fetch_document(url, accept)).await;
        // Outside a discovery batch only share concurrent reads. Polls must
        // observe changes, including a newly visible version after a 404.
        if !self.batch || !matches!(result, Ok(Some(_))) {
            let mut reads = self.reads.lock().await;
            if reads
                .get(&key)
                .is_some_and(|current| Arc::ptr_eq(current, &read))
            {
                reads.remove(&key);
            }
        }
        (
            result
                .as_ref()
                .map(|body| body.as_deref().map(parse))
                .map_err(Clone::clone),
            *status,
        )
    }

    async fn fetch_document(&self, url: &str, accept: &str) -> Document {
        const ATTEMPTS: u32 = 4;
        let crates = self
            .endpoints()
            .base(Registry::CratesIo)
            .is_some_and(|base| url.starts_with(&format!("{base}/crates/")));
        for attempt in 0..ATTEMPTS {
            if crates {
                crate::request_policy::crates_permit().await;
            }
            let response = self.client.get(url).header("accept", accept).send().await;
            let (error, status) = match response {
                Ok(response) => {
                    let status = response.status();
                    if self.verbose {
                        eprintln!("GET {url} -> {status} (attempt {})", attempt + 1);
                    }
                    if status == reqwest::StatusCode::NOT_FOUND {
                        return (Ok(None), None);
                    }
                    let retry_status = (crates && status.as_u16() == 403)
                        || matches!(status.as_u16(), 408 | 429 | 500 | 502 | 503 | 504);
                    if retry_status && attempt + 1 < ATTEMPTS {
                        let delay = crate::request_policy::retry_delay(
                            response
                                .headers()
                                .get("retry-after")
                                .and_then(|value| value.to_str().ok()),
                            attempt,
                        );
                        if delay > Duration::from_secs(60) {
                            return (
                                Err(format!("HTTP {status} retry delay exceeds one minute")),
                                Some(status.as_u16()),
                            );
                        }
                        drop(response);
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    if !status.is_success() {
                        return (Err(format!("HTTP {status}")), Some(status.as_u16()));
                    }
                    match response.bytes().await {
                        Ok(body) => {
                            return (Ok(Some(body.to_vec())), Some(status.as_u16()));
                        }
                        Err(error) => (error, Some(status.as_u16())),
                    }
                }
                Err(error) => (error, None),
            };
            let retry = attempt + 1 < ATTEMPTS
                && (error.is_timeout()
                    || error.is_connect()
                    || error.is_request()
                    || error.is_body()
                    || error.is_decode());
            if self.verbose {
                let action = if retry { "; retrying" } else { "" };
                eprintln!(
                    "GET {url} failed (attempt {}): {error}{action}",
                    attempt + 1
                );
            }
            if !retry {
                let error = error.without_url();
                let message = std::error::Error::source(&error)
                    .map_or_else(|| error.to_string(), |cause| format!("{error}: {cause}"));
                return (Err(message), status);
            }
            tokio::time::sleep(crate::request_policy::retry_delay(None, attempt)).await;
        }
        unreachable!("bounded request attempts return a result")
    }

    /// Ask crates.io whether a token still authenticates, through an
    /// endpoint only the website session may use. The token is sent only to
    /// `base` and never printed; `None` when the answer is unclear.
    pub async fn crates_token_state(&self, base: &str, token: &str) -> Option<TokenState> {
        let url = format!("{base}/me/tokens");
        let response = self
            .client
            .get(&url)
            .header("accept", "application/json")
            .header("authorization", token)
            .send()
            .await;
        match response {
            Ok(response) => {
                let status = response.status().as_u16();
                if self.verbose {
                    eprintln!("GET {url} -> {status}");
                }
                let body = response
                    .bytes()
                    .await
                    .ok()
                    .and_then(|body| serde_json::from_slice(&body).ok())
                    .unwrap_or(Value::Null);
                token_state(status, &body)
            }
            Err(error) => {
                if self.verbose {
                    eprintln!("GET {url} failed: {error}");
                }
                None
            }
        }
    }

    /// Call the crates.io API at `url` with `token`; status 0 when the request
    /// failed. Only the method, URL, and status are traced, never the token.
    pub async fn token_call(
        &self,
        method: &str,
        url: &str,
        token: &str,
        body: Option<&Value>,
    ) -> (u16, Value) {
        let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or_default();
        let mut request = self
            .client
            .request(method.clone(), url)
            .timeout(Duration::from_secs(30))
            .header("accept", "application/json")
            .header("authorization", token);
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(body.to_string());
        }
        match request.send().await {
            Ok(response) => {
                let status = response.status().as_u16();
                if self.verbose {
                    eprintln!("{method} {url} -> {status}");
                }
                let body = response
                    .bytes()
                    .await
                    .ok()
                    .and_then(|body| serde_json::from_slice(&body).ok())
                    .unwrap_or(Value::Null);
                (status, body)
            }
            Err(error) => {
                if self.verbose {
                    eprintln!("{method} {url} failed: {error}");
                }
                (0, json!({ "errors": [{ "detail": error.to_string() }] }))
            }
        }
    }

    /// Probe one package; unknown fields stay `None`.
    pub async fn probe_package(&self, package: &Package) -> PackageState {
        if matches!(
            package.registry,
            Registry::MavenCentral | Registry::GoModules
        ) {
            return self.distribution_state(package).await;
        }
        let Some(url) = self.endpoints.state_url(package) else {
            return PackageState {
                audit: BTreeMap::from([(
                    "registry_state_reason".into(),
                    json!("public registry lookup is unsupported; publication is unverified"),
                )]),
                ..PackageState::default()
            };
        };
        let (mut lookup, registry_http_status) = self.get_json_status(&url).await;
        let mut exact_url = None;
        if matches!(lookup, Lookup::Missing) && package.registry == Registry::Npm {
            if let Some(version) = &package.version {
                let exact = format!(
                    "{}{}",
                    url.trim_end_matches("latest"),
                    encode_uri_component(version)
                );
                lookup = self.get_json(&exact).await;
                exact_url = Some(exact);
                if let Lookup::Found(document) = &lookup {
                    if document["version"].as_str() != Some(version.as_str()) {
                        lookup = Lookup::Unknown;
                    }
                }
            }
        }
        let mut document = match lookup {
            Lookup::Unknown => {
                return PackageState {
                    registry_http_status,
                    audit: if exact_url.is_some() {
                        BTreeMap::from([(
                            "version_state".into(),
                            json!("manifest-version-unknown"),
                        )])
                    } else if package.version.is_some()
                        && matches!(package.registry, Registry::NuGet | Registry::Packagist)
                    {
                        BTreeMap::from([
                            ("version_state".into(), json!("manifest-version-unknown")),
                            ("version_evidence_url".into(), json!(url)),
                        ])
                    } else {
                        BTreeMap::new()
                    },
                    ..PackageState::default()
                }
            }
            Lookup::Missing => {
                return PackageState {
                    exists: Some(false),
                    trusted: (package.registry != Registry::DockerHub).then_some(false),
                    audit: exact_url.map_or_else(BTreeMap::new, |exact| {
                        BTreeMap::from([
                            ("manifest_version_exists".into(), json!(false)),
                            ("version_state".into(), json!("manifest-version-absent")),
                            ("version_evidence_url".into(), json!(exact)),
                        ])
                    }),
                    ..PackageState::default()
                }
            }
            Lookup::Found(document) => document,
        };
        if !valid_metadata(package, &document) {
            return PackageState {
                audit: invalid_version_metadata(package, &url, "invalid registry metadata"),
                ..PackageState::default()
            };
        }
        if package.registry == Registry::Npm && document["version"] == "0.0.0-stage" {
            if let Some(version) = package.version.as_deref().filter(|v| *v != "0.0.0-stage") {
                let target = format!(
                    "{}{}",
                    url.trim_end_matches("latest"),
                    encode_uri_component(version)
                );
                for ms in [0, 500, 1500] {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    match self.get_json(&target).await{
                        Lookup::Found(found) if found["name"]==package.name && found["version"]==version && valid_integrity(&found)=>{
                            document=found;
                            exact_url=Some(target);
                            break;
                        }
                        Lookup::Unknown=>break,
                        _=>eprintln!("npm is processing {}@{version}. Waiting for public integrity metadata.",package.name),
                    }
                }
            }
        }
        if package.registry == Registry::Npm && document["version"] == "0.0.0-stage" {
            let mut audit = invalid_version_metadata(
                package,
                &url,
                "npm is processing the first release; wait before publishing again",
            );
            audit.insert("version_state".into(), json!("processing"));
            return PackageState {
                audit,
                ..PackageState::default()
            };
        }
        if package.registry == Registry::Packagist
            && document["packages"][&package.name]
                .as_array()
                .is_none_or(|versions| {
                    versions.iter().any(|version| {
                        version["version"]
                            .as_str()
                            .is_none_or(|tag| tag.trim().is_empty())
                    })
                })
        {
            return PackageState {
                audit: invalid_version_metadata(package, &url, "invalid Packagist metadata"),
                ..PackageState::default()
            };
        }
        if package.registry == Registry::NuGet
            && document["versions"].as_array().is_none_or(|versions| {
                versions.iter().any(|version| {
                    version
                        .as_str()
                        .and_then(crate::publication_state::normalized_nuget_version)
                        .is_none()
                })
            })
        {
            return PackageState {
                audit: invalid_version_metadata(package, &url, "invalid NuGet metadata"),
                ..PackageState::default()
            };
        }
        let mut state = match package.registry {
            Registry::NuGet => PackageState {
                exists: document["versions"]
                    .as_array()
                    .map(|versions| !versions.is_empty()),
                ..PackageState::default()
            },
            Registry::Packagist => PackageState {
                exists: document["packages"][&package.name]
                    .as_array()
                    .map(|versions| !versions.is_empty()),
                ..PackageState::default()
            },
            Registry::Npm => PackageState {
                exists: Some(true),
                trusted: Some(npm_trusted(&document)),
                version: document["version"].as_str().map(str::to_owned),
                provenance_repositories: if let Some(url) =
                    document["dist"]["attestations"]["url"].as_str()
                {
                    match self.get_json(url).await {
                        Lookup::Found(value) => provenance_repositories(&value),
                        _ => Vec::new(),
                    }
                } else {
                    Vec::new()
                },
                ..PackageState::default()
            },
            Registry::CratesIo => {
                let latest = document["versions"].as_array().and_then(|versions| {
                    versions
                        .iter()
                        .find(|version| version["num"] == document["crate"]["max_version"])
                        .or_else(|| versions.first())
                });
                let source = latest.map_or(&Value::Null, |version| &version["trustpub_data"]);
                PackageState {
                    exists: Some(true),
                    trusted: Some(truthy(source)),
                    provenance_repositories: publisher_identities(source)
                        .into_iter()
                        .map(|publisher| publisher.repository)
                        .collect(),
                    publisher_settings_reason: Some("publisher settings require an authenticated crates.io session; public provenance is independent".into()),
                    version: None,
                    ..PackageState::default()
                }
            }
            Registry::PyPi => {
                let provenance = self.pypi_provenance(&document).await;
                PackageState {
                    exists: Some(true),
                    trusted: provenance.as_ref().map(|doc| !doc.is_null()),
                    provenance_repositories: provenance
                        .as_ref()
                        .map_or_default(provenance_repositories),
                    ..PackageState::default()
                }
            }
            _ => PackageState {
                exists: Some(true),
                ..PackageState::default()
            },
        };
        state.audit =
            crate::publication_state::evidence_from(self, package, &document, &url, exact_url)
                .await;
        state
    }

    async fn pypi_provenance(&self, document: &Value) -> Option<Value> {
        let files: std::collections::BTreeSet<_> = document["urls"]
            .as_array()?
            .iter()
            .filter_map(|row| row["filename"].as_str())
            .filter(|name| !name.is_empty())
            .collect();
        let base = self.endpoints.base(Registry::PyPi)?;
        let name = encode_uri_component(document["info"]["name"].as_str()?);
        let version = encode_uri_component(document["info"]["version"].as_str()?);
        let mut complete = !files.is_empty() && files.len() <= 8;
        for file in files.into_iter().take(8) {
            let url = format!(
                "{base}/integrity/{name}/{version}/{}/provenance",
                encode_uri_component(file)
            );
            match self.get_json(&url).await {
                Lookup::Missing => {}
                Lookup::Found(doc)
                    if doc["attestation_bundles"]
                        .as_array()
                        .is_some_and(|bundles| {
                            bundles.iter().any(|bundle| {
                                let publisher = &bundle["publisher"];
                                publisher["kind"] == "GitHub"
                                    && publisher["workflow"]
                                        .as_str()
                                        .is_some_and(|s| !s.is_empty())
                                    && publisher["repository"].as_str().is_some_and(|s| {
                                        s.split_once('/').is_some_and(|(owner, repo)| {
                                            !owner.is_empty()
                                                && !repo.is_empty()
                                                && !repo.contains('/')
                                        })
                                    })
                            })
                        }) =>
                {
                    return Some(doc)
                }
                _ => complete = false,
            }
        }
        complete.then_some(Value::Null)
    }

    /// Look up every publishable package concurrently. Unknown state is left
    /// unset so plans keep every conditional step.
    pub async fn probe_registry_state(&self, inspection: &Inspection) -> Inspection {
        self.probe_registry_state_with(inspection, true).await
    }

    /// Probe an API-discovered repository whose canonical identity is already known.
    pub async fn probe_known_repository(&self, inspection: &Inspection) -> Inspection {
        self.probe_registry_state_with(inspection, false).await
    }

    async fn probe_registry_state_with(
        &self,
        inspection: &Inspection,
        resolve: bool,
    ) -> Inspection {
        let mut probed = inspection.clone();
        if resolve {
            resolve_repository(&mut probed, self.verbose).await;
        }
        inspect_manifest_repositories(&mut probed);
        let mut tasks = tokio::task::JoinSet::new();
        let mut queues = BTreeMap::new();
        for (index, package) in probed
            .packages
            .iter()
            .enumerate()
            .filter(|(_, p)| p.publishable)
        {
            queues
                .entry(package.registry)
                .or_insert_with(BTreeMap::new)
                .entry((package.name.clone(), package.version.clone()))
                .or_insert_with(Vec::new)
                .push(index);
        }
        // A fixed number of workers per provider. Duplicate manifests share a single lookup.
        let batch = Self {
            reads: PendingReads::default(),
            batch: true,
            ..self.clone()
        };
        for queue in queues.into_values() {
            let mut workers: [Vec<_>; 4] = std::array::from_fn(|_| Vec::new());
            for (position, indices) in queue.into_values().enumerate() {
                workers[position % 4].push((probed.packages[indices[0]].clone(), indices));
            }
            for worker in workers.into_iter().filter(|w| !w.is_empty()) {
                let client = batch.clone();
                tasks.spawn(async move {
                    let mut results = Vec::new();
                    for (package, indices) in worker {
                        let state = client.probe_package(&package).await;
                        results.extend(indices.into_iter().map(|index| (index, state.clone())));
                    }
                    results
                });
            }
        }
        let mut npm_account = None;
        let mut trust = BTreeMap::new();
        while let Some(result) = tasks.join_next().await {
            for (index, state) in result.unwrap_or_default() {
                let package = &mut probed.packages[index];
                for key in [
                    "manifest_version_exists",
                    "version_state",
                    "registry_state_reason",
                    "latest_version",
                    "registry_owners",
                    "registry_account",
                    "publisher_receipt",
                    "registry_repository",
                    "version_evidence_url",
                    "registry_evidence_url",
                    "stable_tag",
                    "tagged_release_exists",
                    "registry_identity",
                ] {
                    package.audit.remove(key);
                }
                package.audit.extend(state.audit);
                package.registry_http_status = state.registry_http_status;
                package.publisher_settings_reason = state.publisher_settings_reason;
                package.publisher_settings_verified = None;
                package.exists_on_registry = state.exists;
                package.trusted_publishing = state.trusted;
                package.provenance_repositories = state.provenance_repositories;
                package.configured_publishers = state.configured_publishers;
                if package.registry == Registry::Npm && state.exists == Some(true) {
                    if package
                        .audit
                        .get("registry_owners")
                        .and_then(Value::as_array)
                        .is_some_and(|v| !v.is_empty())
                    {
                        if npm_account.is_none() {
                            npm_account = Some(
                                identity_command(
                                    "npm",
                                    &["whoami", "--browser=false"],
                                    std::path::Path::new(&inspection.repository.root),
                                    self.verbose,
                                )
                                .await,
                            );
                        }
                        if let Some(Some(account)) = &npm_account {
                            package
                                .audit
                                .insert("registry_account".into(), Value::from(account.trim()));
                        }
                    }
                    let publishers = match trust.entry(package.name.clone()) {
                        std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                        std::collections::btree_map::Entry::Vacant(entry) => entry.insert(
                            identity_command(
                                "npm",
                                &["trust", "list", &package.name, "--browser=false"],
                                std::path::Path::new(&inspection.repository.root),
                                self.verbose,
                            )
                            .await
                            .and_then(|output| crate::setup::npm_settings::parse(&output)),
                        ),
                    };
                    package.configured_publishers.clone_from(publishers);
                    if let Some(entry) =
                        crate::setup::npm_settings::recent(package, &probed.repository)
                    {
                        package.configured_publishers = Some(vec![entry]);
                        package.publisher_settings_reason =
                            Some("recently confirmed npm publisher".into());
                    }
                }
                let urls = package.manifest_urls.clone();
                compare_repositories(package, &probed.repository, &urls);
                verify_publisher_settings(package, &probed.repository);
            }
        }
        probed
    }
}

/// Report whether an npm version document was published by a trusted publisher.
#[must_use]
pub fn npm_trusted(document: &Value) -> bool {
    truthy(&document["_npmUser"]["trustedPublisher"])
}

/// JavaScript-style truthiness for JSON values.
#[must_use]
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn valid_metadata(package: &Package, doc: &Value) -> bool {
    let name = package.name.as_str();
    let matches = |value: &Value| value.is_null() || value == name;
    let text = |value: &Value| value.as_str().is_some_and(|s| !s.trim().is_empty());
    match package.registry {
        Registry::Npm | Registry::RubyGems => doc["name"] == name && text(&doc["version"]),
        Registry::CratesIo => {
            (doc["crate"]["name"] == name || doc["crate"]["id"] == name)
                && matches(&doc["crate"]["name"])
                && matches(&doc["crate"]["id"])
                && doc["versions"].as_array().is_some_and(|rows| {
                    rows.iter().all(|v| text(&v["num"]) && matches(&v["crate"]))
                })
        }
        Registry::PyPi => {
            let normalize = |s: &str| {
                s.split(['-', '_', '.'])
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("-")
                    .to_lowercase()
            };
            doc["info"]["name"]
                .as_str()
                .is_some_and(|n| normalize(n) == normalize(name))
                && text(&doc["info"]["version"])
                && doc["releases"].is_object()
                && doc.get("urls").is_none_or(Value::is_array)
        }
        Registry::DockerHub => doc["name"].as_str().is_some_and(|n| {
            n == name
                || doc["namespace"]
                    .as_str()
                    .is_some_and(|owner| format!("{owner}/{n}") == name)
        }),
        Registry::Jsr => {
            doc["versions"].is_object()
                && (doc["name"] == name
                    || doc["scope"]
                        .as_str()
                        .zip(doc["name"].as_str())
                        .is_some_and(|(scope, n)| format!("@{scope}/{n}") == name))
        }
        _ => true,
    }
}

fn valid_integrity(doc: &Value) -> bool {
    use base64::Engine as _;
    doc["dist"]["integrity"]
        .as_str()
        .and_then(|hash| hash.strip_prefix("sha512-"))
        .is_some_and(|s| {
            base64::engine::general_purpose::STANDARD
                .decode(s)
                .is_ok_and(|bytes| bytes.len() == 64)
        })
}
