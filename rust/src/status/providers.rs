//! Exact publication evidence used only by the read-only status command.
use super::{gh, json, Package, Registry, RegistryClient, Value};
use package_registry_manager::registry_state::{
    encode_uri_component as encode, Lookup, PackageState,
};

pub(super) fn supplemental(registry: Registry) -> bool {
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
