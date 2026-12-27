//! Exact publication evidence used only by the read-only status command.
use super::{gh, json, Package, Registry, RegistryClient, Value};
use package_registry_manager::registry_state::{
    encode_uri_component as encode, Lookup, PackageState,
};

pub(super) const fn supplemental(registry: Registry) -> bool {
    matches!(
        registry,
        Registry::Ghcr | Registry::Swiftpm | Registry::RubyGems | Registry::DockerHub
    )
}

async fn github_tags(owner: &str, image: &str) -> Option<(String, Vec<String>)> {
    if owner.is_empty()
        || !owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || image.is_empty()
    {
        return None;
    }
    for scope in ["orgs", "users"] {
        let api = format!(
            "{scope}/{owner}/packages/container/{}/versions",
            encode(image)
        );
        let Ok(pages) = gh(&["api", &api, "--paginate", "--slurp"]).await else {
            continue;
        };
        let mut tags = Vec::new();
        for page in pages.as_array()? {
            for version in page.as_array()? {
                for tag in version["metadata"]["container"]["tags"].as_array()? {
                    tags.push(tag.as_str()?.to_owned());
                }
            }
        }
        if !tags.is_empty() {
            return Some((format!("https://api.github.com/{api}"), tags));
        }
    }
    None
}

async fn exact(
    client: &RegistryClient,
    item: &Package,
    slug: Option<&str>,
) -> Option<(String, bool)> {
    let version = item.version.as_deref()?;
    match item.registry {
        Registry::Ghcr => {
            let (owner, image) = item.name.trim_start_matches("ghcr.io/").split_once('/')?;
            let (url, tags) = github_tags(owner, image).await?;
            Some((url, tags.iter().any(|tag| tag == version)))
        }
        Registry::Swiftpm => {
            let repo = item
                .audit
                .get("distribution_repository")
                .and_then(Value::as_str)
                .or(if item.manifest == "Package.swift" {
                    slug
                } else {
                    None
                })?;
            let tag = version.trim_start_matches('v');
            let api = format!("repos/{repo}/git/ref/tags/{}", encode(tag));
            let result = gh(&["api", &api]).await.ok()?;
            (result["ref"] == format!("refs/tags/{tag}"))
                .then(|| (format!("https://api.github.com/{api}"), true))
        }
        Registry::RubyGems => {
            let url = client
                .endpoints()
                .state_url(item)?
                .replace("/gems/", "/versions/");
            let Lookup::Found(rows) = client.get_json(&url).await else {
                return None;
            };
            let mut found = false;
            for row in rows.as_array()? {
                found |= row["number"].as_str()? == version;
            }
            Some((url, found))
        }
        Registry::DockerHub => {
            let url = format!(
                "{}/tags/{}",
                client.endpoints().state_url(item)?,
                encode(version)
            );
            match client.get_json(&url).await {
                Lookup::Found(tag) if tag["name"] == version => Some((url, true)),
                Lookup::Missing => Some((url, false)),
                _ => None,
            }
        }
        _ => None,
    }
}

pub(super) async fn probe(
    client: &RegistryClient,
    item: &Package,
    slug: Option<&str>,
) -> PackageState {
    if !supplemental(item.registry) {
        return client.probe_package(item).await;
    }
    let mut state = PackageState {
        exists: item.exists_on_registry,
        ..PackageState::default()
    };
    if let Some((url, present)) = exact(client, item, slug).await {
        state.exists = Some(true);
        state
            .audit
            .insert("manifest_version_exists".into(), json!(present));
        state
            .audit
            .insert("version_evidence_url".into(), json!(url));
        if !present {
            state
                .audit
                .insert("version_state".into(), json!("manifest-version-absent"));
        }
    } else {
        state.audit.insert(
            "registry_state_reason".into(),
            json!("exact version unavailable. Check tag, repository and registry read access"),
        );
        state
            .audit
            .insert("version_state".into(), json!("manifest-version-unknown"));
    }
    state
}

/// Cache paginated reads within one repository. Keep variable values out of the report.
pub(super) async fn gate_state(
    item: &Package,
    slug: &str,
    cache: &mut std::collections::BTreeMap<String, Value>,
) -> Option<&'static str> {
    let gate = item.authentication_gate.as_ref()?;
    if gate.ineffective {
        return None;
    }
    let root = format!("repos/{slug}");
    let mut scopes = Vec::new();
    if let Some(env) = &item.environment {
        scopes.push(format!("{root}/environments/{}/variables", encode(env)));
    }
    scopes.push(format!("{root}/actions/variables"));
    scopes.push(format!("{root}/actions/organization-variables"));
    for scope in scopes {
        let pages = match cache.entry(scope) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                let pages = gh(&["api", entry.key(), "--paginate", "--slurp"])
                    .await
                    .unwrap_or_default();
                entry.insert(pages)
            }
        };
        let pages = pages.as_array()?;
        if pages.is_empty() {
            return None;
        }
        for page in pages {
            for variable in page["variables"].as_array()? {
                if variable["name"]
                    .as_str()?
                    .eq_ignore_ascii_case(&gate.variable)
                {
                    return Some(
                        if variable["value"]
                            .as_str()?
                            .eq_ignore_ascii_case(&gate.value)
                        {
                            "enabled"
                        } else {
                            "disabled"
                        },
                    );
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use package_registry_manager::model::AuthenticationGate;
    #[tokio::test]
    async fn environment_precedes_repository_and_denial_remains_unknown() {
        let mut item = Package::new(Registry::Npm, "demo".into(), None, "package.json".into());
        item.authentication_gate = Some(AuthenticationGate {
            variable: "MODE".into(),
            value: "oidc".into(),
            ineffective: false,
        });
        item.environment = Some("prod".into());
        let mut cache = std::collections::BTreeMap::from([
            (
                "repos/org/repo/environments/prod/variables".into(),
                json!([{"variables":[{"name":"MODE","value":"token"}]}]),
            ),
            (
                "repos/org/repo/actions/variables".into(),
                json!([{"variables":[{"name":"MODE","value":"OIDC"}]}]),
            ),
        ]);
        assert_eq!(
            gate_state(&item, "org/repo", &mut cache).await,
            Some("disabled")
        );
        cache.insert(
            "repos/org/repo/environments/prod/variables".into(),
            Value::Null,
        );
        assert_eq!(gate_state(&item, "org/repo", &mut cache).await, None);
        item.environment = None;
        assert_eq!(
            gate_state(&item, "org/repo", &mut cache).await,
            Some("enabled")
        );
    }
}

/// Only successful upload jobs can bind a push run to a package version.
pub(super) async fn resolve_versions(record: &mut Value, items: &[Package], slug: &str) {
    use package_registry_manager::{
        bootstrap_recovery::published_versions,
        github::{GhManager, GithubGateway},
    };
    let names: Vec<_> = items
        .iter()
        .filter(|p| {
            p.registry == Registry::Npm && p.workflow.as_deref() == record["workflow"].as_str()
        })
        .map(|p| p.name.clone())
        .collect();
    if names.is_empty() || !record["version"].is_null() || record["state"] != "succeeded" {
        return;
    }
    let mut versions = serde_json::Map::new();
    let Some(jobs) = record["jobs"].as_array() else {
        return;
    };
    for id in jobs
        .iter()
        .filter(|j| {
            j["conclusion"] == "success"
                && package_registry_manager::release_runs::published(std::slice::from_ref(*j))
        })
        .filter_map(|j| j["id"].as_u64())
        .take(8)
    {
        if let Ok(log) = GhManager.job_log(slug, id, std::path::Path::new(".")).await {
            for (name, v) in published_versions(&log, &names) {
                let value = if versions.get(&name).is_some_and(|prev: &Value| prev != &v) {
                    Value::Null
                } else {
                    json!(v)
                };
                versions.insert(name, value);
            }
        }
    }
    if let Some(first) = versions.values().next() {
        if versions.values().all(|v| v == first) {
            record["version"] = first.clone();
        }
    }
    record["npm_versions"] = Value::Object(versions);
}
