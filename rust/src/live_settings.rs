//! Reuse live publisher settings across checkouts in one invocation.
use anyhow::Result;
use package_registry_manager::browser_options::BrowserOptions;
use package_registry_manager::{Inspection, Registry};

// One CLI invocation uses one browser profile. Share only raw, live settings.
// Each checkout must still verify its own repository, workflow and grants.
pub type LiveSettings = std::collections::BTreeMap<
    (Registry, String, Option<String>),
    Vec<package_registry_manager::model::PublisherIdentity>,
>;

#[allow(clippy::future_not_send)]
pub async fn verify_publishers(
    settings: &mut LiveSettings,
    inspection: &mut Inspection,
    browser: &BrowserOptions,
    profile: &std::path::Path,
    verbose: bool,
    registries: &[Registry],
    package: Option<&str>,
) -> Result<()> {
    let key = |item: &package_registry_manager::Package| {
        (
            item.registry,
            item.name.clone(),
            item.audit
                .get("registry_account")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned),
        )
    };
    let selected = |item: &package_registry_manager::Package| {
        item.exists_on_registry == Some(true)
            && (registries.is_empty() || registries.contains(&item.registry))
            && package.is_none_or(|name| name == item.name)
            && matches!(item.registry, Registry::Npm | Registry::CratesIo)
    };
    for item in inspection.packages.iter_mut().filter(|item| selected(item)) {
        if let Some(entries) = settings.get(&key(item)) {
            item.configured_publishers = Some(entries.clone());
            item.publisher_settings_reason = None;
            item.audit.remove("publisher_receipt");
            let urls = item.manifest_urls.clone();
            package_registry_manager::repository_identity::compare_repositories(
                item,
                &inspection.repository,
                &urls,
            );
            package_registry_manager::repository_identity::verify_publisher_settings(
                item,
                &inspection.repository,
            );
        }
    }
    let shared = if registries.is_empty() || registries.contains(&Registry::Npm) {
        package_registry_manager::setup::npm_publisher_session(
            inspection, browser, profile, verbose, package,
        )
        .await
    } else {
        None
    };
    if registries.is_empty() || registries.contains(&Registry::CratesIo) {
        package_registry_manager::crates_api::verify_selected(
            inspection, browser, profile, verbose, package, shared,
        )
        .await?;
    } else if let Some(page) = shared {
        page.close().await;
    }
    for item in inspection.packages.iter().filter(|item| selected(item)) {
        if let Some(entries) = &item.configured_publishers {
            settings.insert(key(item), entries.clone());
        }
    }
    Ok(())
}
