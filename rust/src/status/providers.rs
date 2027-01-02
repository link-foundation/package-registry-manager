use super::{gh, json, Package, Registry, Value};
use package_registry_manager::registry_state::encode_uri_component as encode;
pub(super) use package_registry_manager::version_probe::{probe, supplemental};
/// Cache paginated reads within one repository. Keep variable values out of the report.
pub(super) async fn gate_state(
    item: &mut Package,
    slug: &str,
    cache: &mut std::collections::BTreeMap<String, Value>,
) -> Option<&'static str> {
    let gate = item.authentication_gate.as_ref()?;
    if gate.ineffective {
        return None;
    }
    let root = format!("repos/{slug}");
    let env_path = |env: &str| format!("{root}/environments/{}/variables", encode(env));
    let repo = format!("{root}/actions/variables");
    let org = format!("{root}/actions/organization-variables");
    let environments = item.environment.iter().map(String::as_str).chain(
        item.audit
            .get("authentication_consumers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|c| c["step_gate"] == true)
            .filter_map(|c| c["environment"].as_str()),
    );
    let mut scopes = std::collections::BTreeMap::new();
    for scope in environments
        .filter(|e| !e.contains("${{"))
        .map(env_path)
        .chain([repo.clone(), org.clone()])
    {
        let pages = match cache.entry(scope.clone()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                let pages = gh(&["api", entry.key(), "--paginate", "--slurp"])
                    .await
                    .unwrap_or_default();
                entry.insert(pages)
            }
        };
        scopes.insert(
            scope,
            scope_state(pages, &gate.variable, &gate.value).unwrap_or("inaccessible"),
        );
    }
    let inherited = if scopes[&repo] == "absent" {
        scopes[&org]
    } else {
        scopes[&repo]
    };
    let resolve = |env: Option<&str>| {
        env.map_or(inherited, |e| match scopes.get(&env_path(e)).copied() {
            Some("absent") => inherited,
            Some(state) => state,
            None => "unknown",
        })
    };
    let effective = resolve(item.environment.as_deref());
    if let Some(consumers) = item
        .audit
        .get_mut("authentication_consumers")
        .and_then(Value::as_array_mut)
    {
        for consumer in consumers.iter_mut().filter(|c| c["step_gate"] == true) {
            consumer["gate_state"] = json!(resolve(consumer["environment"].as_str()));
        }
    }
    item.audit.insert("gate_scopes".into(), json!(scopes));
    Some(effective)
}

fn scope_state(pages: &Value, name: &str, expected: &str) -> Option<&'static str> {
    for page in pages.as_array().filter(|p| !p.is_empty())? {
        for variable in page["variables"].as_array()? {
            if variable["name"].as_str()?.eq_ignore_ascii_case(name) {
                let value = variable["value"].as_str()?;
                let enabled = if expected == "nonempty" {
                    !value.is_empty()
                } else {
                    value.eq_ignore_ascii_case(expected)
                };
                return Some(if enabled { "enabled" } else { "disabled" });
            }
        }
    }
    Some("absent")
}

fn merge_publications(versions: &mut serde_json::Map<String, Value>, log: &str, names: &[String]) {
    for (name, v) in package_registry_manager::bootstrap_recovery::publication_lines(log, names) {
        let value = if versions.get(&name).is_some_and(|prev| prev != &v) {
            Value::Null
        } else {
            json!(v)
        };
        versions.insert(name, value);
    }
}

/// Only successful upload jobs can bind a push run to a package version.
pub(super) async fn resolve_versions(record: &mut Value, items: &[Package], slug: &str) {
    use package_registry_manager::github::{GhManager, GithubGateway};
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
            merge_publications(&mut versions, &log, &names);
        }
    }
    if let Some(first) = versions.values().next() {
        if versions.values().all(|v| v == first) {
            record["version"] = first.clone();
        }
    }
    record["npm_versions"] = Value::Object(versions);
}

pub(super) async fn nuget_user(item: &Package, slug: &str, root: &std::path::Path) -> &'static str {
    use package_registry_manager::github::{GhManager, GithubGateway};
    if item
        .authentication_gate
        .as_ref()
        .is_some_and(|g| g.variable == "NUGET_USER")
    {
        return match item.audit.get("gate_state").and_then(Value::as_str) {
            Some("enabled") => "configured",
            Some("absent" | "disabled") => "missing",
            _ => "unknown",
        };
    }
    let mut args = vec![
        "variable".into(),
        "get".into(),
        "NUGET_USER".into(),
        "--effective".into(),
        "--repo".into(),
        slug.into(),
    ];
    if let Some(environment) = &item.environment {
        args.extend(["--env".into(), environment.clone()]);
    }
    let variable = GhManager.call(&args, None, root).await.unwrap_or_default();
    if variable["verified"] != true {
        "unknown"
    } else if variable["value"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
    {
        "configured"
    } else {
        "missing"
    }
}

pub(super) async fn distribution_evidence(
    root: &str,
    slug: &str,
    packages: &mut Vec<Value>,
    releases: &[Value],
) {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    let Ok(mut child) = tokio::process::Command::new("node")
        .args([
            "--input-type=module",
            "--eval",
            concat!(
                include_str!("../distribution-evidence.mjs"),
                r#"
import {readFileSync} from "node:fs";
const input = JSON.parse(readFileSync(0,"utf8"));
console.log(JSON.stringify(await distributionEvidence(...input)));
"#
            ),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin
            .write_all(
                json!([root, slug, packages, releases])
                    .to_string()
                    .as_bytes(),
            )
            .await;
    }
    if let Ok(output) = child.wait_with_output().await {
        if let Ok(updated) = serde_json::from_slice::<Vec<Value>>(&output.stdout) {
            if updated.len() == packages.len() {
                *packages = updated;
            }
        }
    }
}

pub(super) fn render_evidence(row: &Value) -> anyhow::Result<()> {
    for (label, value) in [
        ("npm validation", &row["publisher_validation"]),
        ("npm evidence", &row["release_evidence"]["npm"]),
        ("NuGet artifact", &row["release_evidence"]["artifact"]),
    ] {
        if !value.is_null() {
            super::write_stdout(&format!("  {label} {value}\n"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use package_registry_manager::model::AuthenticationGate;
    #[test]
    fn exact_publication_is_scoped_and_rejects_conflicting_versions() {
        let names = ["@org/demo".into()];
        let mut versions = serde_json::Map::new();
        merge_publications(
            &mut versions,
            "Published @org/demo@2.0.0 to npm\n+ other@1.5.1",
            &names,
        );
        assert_eq!(json!(versions), json!({"@org/demo":"2.0.0"}));
        merge_publications(
            &mut versions,
            "+ @org/demo@1.5.1\n+ @org/demo@2.0.0",
            &names,
        );
        assert_eq!(json!(versions), json!({"@org/demo":null}));
    }

    #[tokio::test]
    async fn environment_precedes_repository_and_denial_remains_unknown() {
        let mut item = Package::new(Registry::Npm, "demo".into(), None, "package.json".into());
        item.authentication_gate = Some(AuthenticationGate {
            variable: "MODE".into(),
            value: "oidc".into(),
            ineffective: false,
        });
        item.environment = Some("prod".into());
        item.audit.insert(
            "authentication_consumers".into(),
            json!([{"step_gate":true},{"step_gate":true,"environment":"prod"}]),
        );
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
        cache.insert(
            "repos/org/repo/actions/organization-variables".into(),
            json!([{"variables":[]}]),
        );
        assert_eq!(
            gate_state(&mut item, "org/repo", &mut cache).await,
            Some("disabled")
        );
        let consumers = &item.audit["authentication_consumers"];
        assert_eq!(consumers[0]["gate_state"], "enabled");
        assert_eq!(consumers[1]["gate_state"], "disabled");
        cache.insert(
            "repos/org/repo/environments/prod/variables".into(),
            Value::Null,
        );
        assert_eq!(
            gate_state(&mut item, "org/repo", &mut cache).await,
            Some("inaccessible")
        );
        item.environment = None;
        assert_eq!(
            gate_state(&mut item, "org/repo", &mut cache).await,
            Some("enabled")
        );
    }
}
