//! Read-only, signed-in settings for status. Never open a sign-in prompt.
use super::{gh, repository_slug, Inspection, Package, Registry, Value};
use package_registry_manager::{
    automation::Automation,
    browser_options::BrowserOptions,
    model::PublisherIdentity,
    nuget_policy::workflow_identity,
    registry_state::encode_uri_component,
    repository_identity::{compare_repositories, publisher_identities, verify_publisher_settings},
    setup::PYPI_PUBLISHERS_SCRIPT,
};

const GALLERY: &str = "https://www.nuget.org/account/TrustedPublishing";

fn nuget(item: &mut Package, slug: &str, snapshot: &Value, ids: &Value) -> Option<()> {
    if snapshot["ready"] != true
        || snapshot["username"].as_str()?.is_empty()
        || !snapshot["error"].as_str().unwrap_or_default().is_empty()
        || snapshot["pending"] == true
    {
        return None;
    }
    let fallback;
    let logins = if let Some(list) = item
        .audit
        .get("nuget_logins")
        .and_then(Value::as_array)
        .filter(|v| !v.is_empty())
    {
        list.as_slice()
    } else {
        let workflow = workflow_identity(
            item.workflow.as_deref()?,
            &item.workflow_callees,
            &item.warnings,
        )
        .ok()?;
        fallback = [
            serde_json::json!({"workflow":workflow,"environment":item.environment,"package_ids":[item.name]}),
        ];
        &fallback
    };
    let scoped = |p: &Value| {
        p["package_ids"].as_array().is_some_and(|names| {
            names.iter().any(|name| {
                name.as_str()
                    .is_some_and(|n| n.eq_ignore_ascii_case(&item.name))
            })
        })
    };
    let mut relevant = Vec::new();
    for p in snapshot["policies"].as_array()? {
        let repo = format!(
            "{}/{}",
            p["organization"].as_str()?,
            p["repository"].as_str()?
        );
        if repo.eq_ignore_ascii_case(slug)
            && (logins
                .iter()
                .any(|login| login["workflow"] == p["workflow"])
                || scoped(p))
        {
            relevant.push(p);
        }
    }
    let entries = relevant
        .iter()
        .map(|p| PublisherIdentity {
            validation: std::collections::BTreeMap::new(),
            repository: slug.into(),
            id: None,
            workflow: p["workflow"].as_str().map(str::to_owned),
            environment: p["environment"]
                .as_str()
                .filter(|v| !v.is_empty())
                .map(str::to_owned),
            permissions: serde_json::from_value(p["operations"].clone()).ok(),
        })
        .collect();
    let mut verified = true;
    for login in logins {
        let candidate = relevant
            .iter()
            .filter(|p| {
                p["workflow"] == login["workflow"]
                    && p["environment"].as_str().unwrap_or_default()
                        == login["environment"].as_str().unwrap_or_default()
            })
            .min_by_key(|p| {
                (
                    p["activation"] == "inactive",
                    p["evaluation_order"].as_u64().unwrap_or_default(),
                )
            });
        verified &= if let Some(p) = candidate {
            let actual = p["package_ids"].as_array()?;
            let expected = login["package_ids"].as_array()?;
            p["owner_id"].as_str()?.parse::<u64>().ok()? == ids["owner"]["id"].as_u64()?
                && p["repository_id"].as_str()?.parse::<u64>().ok()? == ids["id"].as_u64()?
                && matches!(
                    p["activation"].as_str(),
                    Some("active" | "temporarily-active")
                )
                && !p["package_owner"].as_str()?.is_empty()
                && actual.len() == expected.len()
                && expected.iter().all(|id| {
                    actual.iter().any(|value| {
                        value.as_str().is_some_and(|s| {
                            s.eq_ignore_ascii_case(id.as_str().unwrap_or_default())
                        })
                    })
                })
                && p["operations"].as_array()?.len() == 1
                && p["operations"]
                    .as_array()?
                    .iter()
                    .any(|op| op == "package:push" || op == "package:pushversion")
        } else {
            false
        };
    }
    item.configured_publishers = Some(entries);
    item.publisher_settings_verified = Some(verified);
    Some(())
}

#[allow(clippy::future_not_send)]
async fn read(page: &mut Automation, url: &str, expression: &str) -> Option<Value> {
    page.goto(url).await.ok()?;
    let script = format!(
        r##"location.href.split("?")[0].split("#")[0] === {} ? ({expression}) : null"##,
        serde_json::json!(url)
    );
    page.evaluate(&script).await.ok()
}

#[allow(clippy::future_not_send)]
pub async fn verify(
    inspection: &mut Inspection,
    browser: &BrowserOptions,
    profile: &std::path::Path,
    verbose: bool,
) {
    let selected = |item: &&mut Package| {
        item.exists_on_registry == Some(true)
            && matches!(item.registry, Registry::PyPi | Registry::NuGet)
    };
    let mut packages = inspection.packages.iter_mut().filter(selected).peekable();
    let Some(first) = packages.peek() else {
        return;
    };
    let domain = if first.registry == Registry::NuGet {
        "www.nuget.org"
    } else {
        "pypi.org"
    };
    let mut page = Automation::connect_with_visibility(
        browser,
        profile,
        verbose,
        &[domain],
        !browser.keep_open,
    )
    .await
    .ok();
    let slug = repository_slug(&inspection.repository);
    let mut gallery: Option<(Value, Value)> = None;
    for item in packages {
        item.publisher_settings_verified = None;
        item.configured_publishers = None;
        item.publisher_settings_reason =
            Some("check signed-in publisher settings and repository access".into());
        let Some(page) = &mut page else { continue };
        if item.registry == Registry::PyPi {
            let url = format!(
                "https://pypi.org/manage/project/{}/settings/publishing/",
                encode_uri_component(&item.name)
            );
            let script = format!(
                r#"(() => {{
              const table=document.querySelector(".table--publisher-list");
              if(!table) return null;
              const rows={PYPI_PUBLISHERS_SCRIPT};
              return rows.length===table.querySelectorAll("tbody tr").length ? rows : null;
            }})()"#
            );
            let Some(rows) = read(page, &url, &script).await else {
                continue;
            };
            let entries = publisher_identities(&rows);
            if rows.as_array().is_none_or(|a| a.len() != entries.len()) {
                continue;
            }
            item.configured_publishers = Some(entries);
            let urls = item.manifest_urls.clone();
            compare_repositories(item, &inspection.repository, &urls);
            verify_publisher_settings(item, &inspection.repository);
        } else {
            let Some(slug) = slug.as_deref() else {
                continue;
            };
            if gallery.is_none() {
                let source = include_str!("../nuget-page.mjs")
                    .split_once("export default ")
                    .expect("page function")
                    .1;
                let snapshot = read(page, GALLERY, &format!("({source})()"))
                    .await
                    .unwrap_or_default();
                let ids = gh(&["api", &format!("repos/{slug}")])
                    .await
                    .unwrap_or_default();
                gallery = Some((snapshot, ids));
            }
            let Some((snapshot, ids)) = &gallery else {
                continue;
            };
            if nuget(item, slug, snapshot, ids).is_none() {
                continue;
            }
        }
        item.publisher_settings_reason = None;
    }
    if let Some(page) = page {
        page.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nuget_requires_bound_repository_and_first_active_scope() {
        let mut item = Package::new(Registry::NuGet, "Demo".into(), None, "Demo.csproj".into());
        item.workflow = Some("release.yml".into());
        let policy = json!({"organization":"org","repository":"repo","workflow":"release.yml",
            "owner_id":"12","repository_id":"34","activation":"active","package_owner":"org",
            "operations":["package:push"],"package_ids":["demo"],"evaluation_order":2});
        let ids = json!({"owner":{"id":12},"id":34});
        let mut page = json!({"ready":true,"username":"owner","policies":[policy,policy]});
        assert!(nuget(&mut item, "org/repo", &page, &Value::Null).is_none());
        nuget(&mut item, "org/repo", &page, &ids).unwrap();
        assert_eq!(item.publisher_settings_verified, Some(true));
        page["policies"][1]["evaluation_order"] = json!(1);
        page["policies"][1]["package_ids"] = json!(["other"]);
        nuget(&mut item, "org/repo", &page, &ids).unwrap();
        assert_eq!(item.publisher_settings_verified, Some(false));
    }
}
