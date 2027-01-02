//! Read-only version evidence, separate from ownership and publication authority.
use crate::model::{Package, Registry};
use crate::registry_state::{encode_uri_component as encode, Lookup, PackageState, RegistryClient};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::LazyLock;

static NUGET_VERSION: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^[0-9]+(?:\.[0-9]+){0,3}(?:-[0-9a-z-]+(?:\.[0-9a-z-]+)*)?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$")
        .expect("static NuGet version regex")
});
static GO_VERSION: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+incompatible)?$")
        .expect("static Go version regex")
});

// Proxy responses require canonical SemVer, with only +incompatible metadata.
/// `encodeURIComponent`: everything but unreserved characters is percent-encoded.
fn encode_component(value: &str) -> String {
    value
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}
fn canonical_go_version(version: &str) -> bool {
    GO_VERSION.captures(version).is_some_and(|parts| {
        parts.get(1).is_none_or(|pre| {
            pre.as_str().split('.').all(|part| {
                !(part.len() > 1
                    && part.starts_with('0')
                    && part.bytes().all(|c| c.is_ascii_digit()))
            })
        })
    })
}

/// Normalize the `NuGet` release identity used by the public flat-container API.
#[must_use]
pub fn normalized_nuget_version(version: &str) -> Option<String> {
    if !NUGET_VERSION.is_match(version) {
        return None;
    }
    let public = version.split('+').next()?.to_ascii_lowercase();
    let (release, prerelease) = public
        .split_once('-')
        .map_or((public.as_str(), None), |(a, b)| (a, Some(b)));
    let mut parts: Vec<_> = release.split('.').collect();
    if parts.is_empty()
        || parts.len() > 4
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    let normalized: Vec<_> = parts
        .iter()
        .map(|p| {
            let p = p.trim_start_matches('0');
            if p.is_empty() {
                "0"
            } else {
                p
            }
        })
        .collect();
    parts = normalized;
    while parts.len() < 3 {
        parts.push("0");
    }
    if parts.len() == 4 && parts[3] == "0" {
        parts.pop();
    }
    let mut version = parts.join(".");
    if let Some(prerelease) = prerelease {
        version.push('-');
        version.push_str(prerelease);
    }
    Some(version)
}

fn insert(fields: &mut BTreeMap<String, Value>, key: &str, value: &Value) {
    if !value.is_null() {
        fields.insert(key.into(), value.clone());
    }
}
/// Numeric releases can be ordered; other version formats remain incomparable.
#[must_use]
pub fn older(expected: &str, latest: &str) -> bool {
    let parse = |value: &str| -> Option<Vec<u64>> {
        let parts = value
            .trim_start_matches('v')
            .split('.')
            .map(str::parse)
            .collect::<Result<Vec<u64>, _>>()
            .ok()?;
        (parts.len() == 3).then_some(parts)
    };
    parse(expected)
        .zip(parse(latest))
        .is_some_and(|(a, b)| a < b)
}
/// Attach exact-version and public source evidence to a successful name lookup.
pub async fn evidence(
    client: &RegistryClient,
    item: &Package,
    doc: &Value,
    url: &str,
) -> BTreeMap<String, Value> {
    evidence_from(client, item, doc, url, None).await
}

pub(crate) async fn evidence_from(
    client: &RegistryClient,
    item: &Package,
    doc: &Value,
    url: &str,
    observed_exact_url: Option<String>,
) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::from([("registry_evidence_url".into(), json!(url))]);
    let latest = match item.registry {
        Registry::Npm => &doc["version"],
        Registry::CratesIo => &doc["crate"]["max_version"],
        Registry::PyPi => &doc["info"]["version"],
        Registry::NuGet => doc["versions"]
            .as_array()
            .and_then(|v| v.last())
            .unwrap_or(&Value::Null),
        Registry::Packagist => {
            // p2/<name>.json carries tagged stable releases only (dev branches live
            // in ~dev.json), so a match is an exact stable tag read back from Packagist.
            let expected = item.version.as_deref().map(|v| v.trim_start_matches('v'));
            if let Some(tag) = doc["packages"][&item.name].as_array().and_then(|tags| {
                tags.iter()
                    .filter_map(|tag| tag["version"].as_str())
                    .find(|tag| Some(tag.strip_prefix('v').unwrap_or(tag)) == expected)
            }) {
                out.insert("stable_tag".into(), json!(tag));
            }
            &doc["packages"][&item.name][0]["version"]
        }
        Registry::Jsr => &doc["latest"],
        _ => &Value::Null,
    };
    if observed_exact_url.is_none() {
        insert(&mut out, "latest_version", latest);
    }
    if item.registry == Registry::Npm {
        insert(
            &mut out,
            "registry_repository",
            doc["repository"]
                .get("url")
                .unwrap_or_else(|| &doc["repository"]),
        );
        insert(&mut out, "registry_description", &doc["description"]);
        if let Some(owners) = doc["maintainers"].as_array() {
            out.insert(
                "registry_owners".into(),
                json!(owners
                    .iter()
                    .filter_map(|v| v["name"].as_str())
                    .collect::<Vec<_>>()),
            );
        }
    }
    if item.registry == Registry::CratesIo {
        insert(&mut out, "registry_repository", &doc["crate"]["repository"]);
    }
    let Some(version) = &item.version else {
        out.insert("version_state".into(), json!("manifest-version-unresolved"));
        return out;
    };
    let exact_url = match item.registry {
        Registry::Npm => Some(format!(
            "{}{version}",
            url.trim_end_matches("latest"),
            version = encode(version)
        )),
        Registry::CratesIo => Some(format!("{url}/{}", encode(version))),
        _ => None,
    };
    let exists = if let Some(observed) = observed_exact_url {
        if item.registry == Registry::Npm {
            out.insert(
                "integrity_valid".into(),
                json!(crate::registry_state::valid_integrity(doc)),
            );
        }
        out.insert("version_evidence_url".into(), json!(observed));
        Some(true)
    } else if let Some(exact_url) = exact_url {
        out.insert("version_evidence_url".into(), json!(exact_url));
        match client.get_json(&exact_url).await {
            Lookup::Missing => Some(false),
            Lookup::Found(value)
                if (item.registry == Registry::Npm
                    && value["version"] == *version
                    && value
                        .get("name")
                        .is_some_and(|name| name == item.name.as_str()))
                    || (item.registry == Registry::CratesIo
                        && value["version"]["num"] == *version
                        && value["version"]
                            .get("crate")
                            .is_some_and(|name| name == item.name.as_str())) =>
            {
                if item.registry == Registry::Npm {
                    out.insert(
                        "integrity_valid".into(),
                        json!(crate::registry_state::valid_integrity(&value)),
                    );
                    out.insert(
                        "version_trusted".into(),
                        json!(crate::registry_state::npm_trusted(&value)),
                    );
                    out.insert(
                        "version_provenance".into(),
                        json!(!value["dist"]["attestations"]["provenance"].is_null()),
                    );
                    insert(&mut out, "version_commit", &value["gitHead"]);
                    insert(
                        &mut out,
                        "version_publisher",
                        &value["_npmUser"]["trustedPublisher"]["id"],
                    );
                }
                Some(true)
            }
            _ => {
                out.insert(
                    "registry_state_reason".into(),
                    json!("exact-version lookup failed or returned invalid metadata"),
                );
                None
            }
        }
    } else {
        out.insert("version_evidence_url".into(), json!(url));
        match item.registry {
            Registry::PyPi => doc["releases"].as_object().map(|v| v.contains_key(version)),
            Registry::Jsr => doc["versions"].as_object().map(|v| v.contains_key(version)),
            Registry::NuGet => {
                let Some(expected) = normalized_nuget_version(version) else {
                    out.insert(
                        "registry_state_reason".into(),
                        json!("invalid NuGet manifest version"),
                    );
                    out.insert("version_state".into(), json!("manifest-version-unknown"));
                    return out;
                };
                doc["versions"].as_array().map(|versions| {
                    versions.iter().any(|value| {
                        value.as_str().and_then(normalized_nuget_version).as_ref()
                            == Some(&expected)
                    })
                })
            }
            Registry::Packagist => doc["packages"][&item.name].as_array().map(|v| {
                v.iter().any(|v| {
                    v["version"].as_str().is_some_and(|v| {
                        v.trim_start_matches('v') == version.trim_start_matches('v')
                    })
                })
            }),
            _ => {
                out.insert(
                    "registry_state_reason".into(),
                    json!("exact-version lookup is unsupported for this provider"),
                );
                None
            }
        }
    };
    if let Some(exists) = exists {
        out.insert("manifest_version_exists".into(), json!(exists));
        if !exists {
            out.insert(
                "version_state".into(),
                json!(if older(version, latest.as_str().unwrap_or_default()) {
                    "stale-manifest-version"
                } else {
                    "manifest-version-absent"
                }),
            );
        }
    }
    if !out.contains_key("manifest_version_exists") && out.contains_key("registry_state_reason") {
        out.insert("version_state".into(), json!("manifest-version-unknown"));
    }
    out
}
impl RegistryClient {
    async fn publication_text(
        &self,
        url: &str,
        state: &mut PackageState,
    ) -> Result<Option<String>, String> {
        let (result, status) = self
            .registry_document(url, "*/*", |body| {
                String::from_utf8_lossy(body).into_owned()
            })
            .await;
        if result.is_err() && status.is_some_and(|code| code >= 400) {
            state.registry_http_status = status;
        }
        result
    }

    /// Maven XML and Go proxy endpoints are not general JSON registry documents.
    pub async fn distribution_state(&self, item: &Package) -> PackageState {
        let Some(base) = self.endpoints().base(item.registry) else {
            return PackageState::default();
        };
        let mut state = PackageState::default();
        if item.registry == Registry::MavenCentral {
            let Some((group, artifact)) = item.name.split_once(':').filter(|(g, a)| {
                [*g, *a].iter().all(|s| {
                    !s.is_empty()
                        && s.chars()
                            .all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
                })
            }) else {
                state.audit.insert(
                    "registry_state_reason".into(),
                    json!("unresolved Maven coordinates"),
                );
                return state;
            };
            let directory = format!("{base}/{}/{artifact}", group.replace('.', "/"));
            let url = format!("{directory}/maven-metadata.xml");
            state
                .audit
                .insert("registry_evidence_url".into(), json!(url));
            let mut failures = Vec::new();
            match self.publication_text(&url, &mut state).await {
                Ok(None) => state.exists = Some(false),
                Ok(Some(text)) if text.contains("<metadata") => {
                    state.exists = Some(true);
                    if let Some(capture) = regex::Regex::new(r"<(?:release|latest)>([^<]+)</")
                        .expect("regex")
                        .captures(&text)
                    {
                        state
                            .audit
                            .insert("latest_version".into(), json!(&capture[1]));
                    }
                }
                Ok(Some(_)) => failures.push("Maven lookup returned invalid metadata".to_owned()),
                Err(error) => failures.push(format!("Maven metadata lookup failed: {error}")),
            }
            if let Some(version) = &item.version {
                if !version.contains(['$', '{', '}', '/', '\\']) {
                    let url = format!(
                        "{directory}/{}/{artifact}-{}.pom",
                        encode(version),
                        encode(version)
                    );
                    state
                        .audit
                        .insert("version_evidence_url".into(), json!(url));
                    let exact = match self.publication_text(&url, &mut state).await {
                        Ok(None) => Some(false),
                        Ok(Some(text))
                            if regex::Regex::new(r"(?s)<project(?:\s[^>]*)?>.*</project\s*>")
                                .expect("regex")
                                .is_match(&text) =>
                        {
                            Some(true)
                        }
                        result => {
                            failures.push(result.map_or_else(
                                |error| format!("Maven exact-version lookup failed: {error}"),
                                |_| {
                                    "Maven exact-version lookup returned invalid metadata"
                                        .to_owned()
                                },
                            ));
                            state
                                .audit
                                .insert("version_state".into(), json!("manifest-version-unknown"));
                            None
                        }
                    };
                    if let Some(exact) = exact {
                        state
                            .audit
                            .insert("manifest_version_exists".into(), json!(exact));
                        if exact {
                            state.exists = Some(true);
                        } else {
                            state.audit.insert(
                                "version_state".into(),
                                json!(if older(
                                    version,
                                    state
                                        .audit
                                        .get("latest_version")
                                        .and_then(Value::as_str)
                                        .unwrap_or_default()
                                ) {
                                    "stale-manifest-version"
                                } else {
                                    "manifest-version-absent"
                                }),
                            );
                        }
                    }
                }
            } else {
                state
                    .audit
                    .insert("version_state".into(), json!("manifest-version-unresolved"));
            }
            if !failures.is_empty() {
                state
                    .audit
                    .insert("registry_state_reason".into(), json!(failures.join("; ")));
            }
        } else {
            let module = item
                .name
                .chars()
                .map(|c| {
                    if c.is_ascii_uppercase() {
                        format!("!{}", c.to_ascii_lowercase())
                    } else {
                        c.to_string()
                    }
                })
                .collect::<String>();
            let url = format!("{base}/{module}/@v/list");
            state
                .audit
                .insert("registry_evidence_url".into(), json!(url));
            let list = self.publication_text(&url, &mut state).await;
            let latest = self.get_json(&format!("{base}/{module}/@latest")).await;
            if let Lookup::Found(doc) = latest {
                if doc["Version"].as_str().is_some_and(canonical_go_version) {
                    state.exists = Some(true);
                    state
                        .audit
                        .insert("latest_version".into(), doc["Version"].clone());
                }
            } else if matches!(latest, Lookup::Missing) && matches!(list, Ok(None)) {
                state.exists = Some(false);
            }
            if let Ok(Some(list)) = list {
                if list
                    .lines()
                    .filter(|line| !line.is_empty())
                    .all(canonical_go_version)
                {
                    let tagged = !list.trim().is_empty();
                    state
                        .audit
                        .insert("tagged_release_exists".into(), json!(tagged));
                    if !tagged && state.exists == Some(true) {
                        state
                            .audit
                            .insert("version_state".into(), json!("no-tagged-release"));
                    }
                } else {
                    state.audit.insert(
                        "registry_state_reason".into(),
                        json!("Go proxy tagged-version list returned invalid metadata"),
                    );
                }
            }
            // Exact module version: the proxy serves @v/<version>.info only once the
            // tag has been fetched, independent of @latest or a stale list cache.
            if let Some(version) = item.version.as_deref().filter(|v| canonical_go_version(v)) {
                let evidence = format!("{base}/{module}/@v/{}.info", encode_component(version));
                let exact = self.publication_text(&evidence, &mut state).await;
                state
                    .audit
                    .insert("version_evidence_url".into(), json!(evidence));
                match exact {
                    Ok(None) => {
                        let outdated = older(
                            version,
                            state
                                .audit
                                .get("latest_version")
                                .and_then(Value::as_str)
                                .unwrap_or_default(),
                        );
                        state
                            .audit
                            .insert("manifest_version_exists".into(), json!(false));
                        state.audit.insert(
                            "version_state".into(),
                            json!(if outdated {
                                "stale-manifest-version"
                            } else {
                                "manifest-version-absent"
                            }),
                        );
                    }
                    Ok(Some(text))
                        if serde_json::from_str::<Value>(&text)
                            .is_ok_and(|doc| doc["Version"].as_str() == Some(version)) =>
                    {
                        state.exists = Some(true);
                        state
                            .audit
                            .insert("manifest_version_exists".into(), json!(true));
                    }
                    _ => {
                        state
                            .audit
                            .insert("version_state".into(), json!("manifest-version-unknown"));
                    }
                }
            }
        }
        if state.exists.is_none() {
            state.audit.insert(
                "registry_state_reason".into(),
                json!("lookup failed or returned invalid metadata"),
            );
        }
        state
    }
}
