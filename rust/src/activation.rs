//! Relate workflow authentication steps to release evidence without exposing credentials.
use crate::{workflows::Workflow, Package, Registry};
use serde_json::{json, Value};

fn consumer(item: &Package, id: &str, job: &Value, permissions: &Value) -> Option<Value> {
    if job["if"] == false {
        return None;
    }
    let steps = job["steps"].as_array()?;
    let legacy = item.registry == Registry::NuGet
        && steps
            .iter()
            .any(|s| s["if"] != false && s.to_string().contains("secrets.NUGET_API_KEY"));
    let auth = steps.iter().find(|s| {
        let action = s["uses"].as_str().unwrap_or_default();
        let run = s["run"].as_str().unwrap_or_default();
        s["if"] != false
            && match item.registry {
                Registry::Npm => {
                    s["env"]
                        .get("NPM_PACKAGE")
                        .unwrap_or_else(|| &job["env"]["NPM_PACKAGE"])
                        .as_str()
                        == Some(item.name.as_str())
                        && (run.contains("verify-npm-trust.mjs")
                            || run.contains("release-preflight.mjs npm"))
                }
                Registry::NuGet => action.to_lowercase().starts_with("nuget/login@"),
                Registry::CratesIo => action.contains("/crates-io-auth-action@"),
                _ => false,
            }
    });
    if !legacy && auth.is_none() {
        return None;
    }
    let auth = auth.unwrap_or(&Value::Null);
    let condition = auth["if"].as_str().unwrap_or_default();
    let step = auth["name"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| auth["uses"].as_str().map(|s| format!("Run {s}")));
    let upload = item.registry != Registry::Npm && item.workflow_jobs.iter().any(|j| j == id);
    let environment = &job["environment"];
    let grant = job.get("permissions").unwrap_or(permissions);
    let login = condition.replace(char::is_whitespace, "").replace('"', "'");
    let mut entry = json!({
        "workflow": item.workflow,
        "job": id,
        "name": job["name"].as_str().unwrap_or(id),
        "environment": environment.get("name").unwrap_or(environment),
        "role": if upload { "upload" } else { "authentication-only" },
        "step": step,
        "step_gate": item.authentication_gate.as_ref().is_some_and(|gate|login.contains(&format!("vars.{}{}",gate.variable,if gate.value=="true" {"=='true'"}else{"!=''"}))),
        "excludes_pr": condition.contains("github.event_name != 'pull_request'"),
        "blocking_auth":auth["uses"].is_string() && auth["continue-on-error"]!=true,
        "legacy_key": legacy
    });
    if auth["uses"].is_string() {
        entry["id_token"] = json!(grant == "write-all" || grant["id-token"] == "write");
    }
    Some(entry)
}

pub(crate) fn audit(items: &mut [Package], workflows: &[Workflow]) {
    let mut cache = std::collections::BTreeMap::new();
    for item in items {
        if item.authentication_gate.is_none() && item.registry != Registry::Npm {
            continue;
        }
        let Some(file) = workflows
            .iter()
            .find(|f| Some(&f.name) == item.workflow.as_ref())
        else {
            continue;
        };
        let doc = cache
            .entry(&file.name)
            .or_insert_with(|| serde_saphyr::from_str::<Value>(&file.contents).unwrap_or_default());
        let Some(jobs) = doc["jobs"].as_object() else {
            continue;
        };
        if item.registry == Registry::Npm {
            crate::npm_bootstrap::requirements(item, jobs);
        }
        let entries: Vec<_> = jobs
            .iter()
            .filter_map(|(id, job)| consumer(item, id, job, &doc["permissions"]))
            .collect();
        let mut credentials = Vec::new();
        let mut denied = Vec::new();
        for entry in &entries {
            let id = entry["job"].as_str().unwrap_or_default();
            if entry["id_token"] == false {
                denied.push(id);
            }
            if !matches!(item.registry, Registry::CratesIo | Registry::NuGet) {
                continue;
            }
            let source = jobs[id].to_string();
            for secret in &item.token_secrets {
                if source.contains(&format!("secrets.{secret}")) {
                    credentials.push(json!({"workflow":item.workflow,"job":id,"environment":entry["environment"],"secret":secret,"unresolved":entry["environment"].as_str().is_some_and(|s|s.contains("${{")),"policy":"Credential selection depends on the login gate","availability":"unknown","selected_method":"unknown","gated":true}));
                }
            }
        }
        if !credentials.is_empty() {
            item.audit
                .insert("token_fallbacks".into(), Value::Array(credentials));
        }
        if !denied.is_empty() {
            item.warnings
                .push(format!("Missing id-token: write in {}", denied.join(", ")));
        }
        let fatal = entries
            .iter()
            .filter(|e| e["blocking_auth"] == true)
            .filter_map(|e| e["job"].as_str())
            .collect::<Vec<_>>();
        if !fatal.is_empty() {
            item.warnings.push(format!("OIDC failure blocks {}. A token selected while the variable is off cannot recover a failed login. Verify credential availability separately.",fatal.join(", ")));
            if item.publishing_policy.as_deref() == Some("variable-gated-oidc-with-token-fallback")
            {
                item.publishing_policy = Some("variable-gated-oidc-or-token".into());
            }
        }
        if !entries.is_empty() {
            item.audit
                .insert("authentication_consumers".into(), json!(entries));
        }
    }
}

fn consumers(item: &Package) -> impl Iterator<Item = &Value> {
    item.audit
        .get("authentication_consumers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn incompatible(item: &Package, workflow: Option<&str>, environment: Option<&str>) -> Vec<String> {
    consumers(item)
        .filter(|c| {
            c["workflow"].as_str() != workflow
                || c["environment"].as_str() != environment
                || c["environment"].to_string().contains("${{")
        })
        .map(|c| c["job"].as_str().unwrap_or_default().to_owned())
        .collect()
}

pub(crate) fn guidance(
    item: &Package,
    workflow: Option<&str>,
    environment: Option<&str>,
) -> String {
    let Some(gate) = &item.authentication_gate else {
        return "Check workflow authentication.".into();
    };
    let file = workflow.or(item.workflow.as_deref());
    let env = environment.or(item.environment.as_deref());
    let jobs = incompatible(item, file, env);
    let align = if jobs.is_empty() {
        String::new()
    } else {
        format!("Incompatible claims in {}. Do not enable a repository-wide gate or broaden trust. Align these jobs with the publisher on a permitted protected branch, keeping pull requests outside the protected environment. An environment-only step gate is a partial migration. ",jobs.join(", "))
    };
    format!("{align}Register or confirm {} for {}. Do not dispatch a release to test authentication. Check publisher and variable readback. After claims match, set or verify {} is {} in the upload scope. Keep fallback credentials until a real OIDC release succeeds and all legacy references are removed.",file.unwrap_or("the caller workflow"),env.unwrap_or("no environment"),gate.variable,gate.value)
}

fn observation(item: &Package, c: &Value, release: &Value) -> Option<Value> {
    if c["workflow"] != release["workflow"]
        || !c["step"].is_string()
        || (item.registry == Registry::Npm
            && c["environment"].as_str() != item.environment.as_deref())
    {
        return None;
    }
    let job = release["jobs"]
        .as_array()?
        .iter()
        .find(|j| j["name"] == c["name"])?;
    let steps = job["steps"].as_array()?;
    let login = steps.iter().find(|s| s["name"] == c["step"])?;
    let exchange = login["conclusion"].as_str()?;
    if !matches!(exchange, "success" | "failure" | "skipped") {
        return None;
    }
    let published = c["role"] == "upload"
        && steps.iter().any(|s| {
            s["conclusion"] == "success"
                && s["name"].as_str().is_some_and(|name| {
                    matches!(
                        name.to_lowercase().as_str(),
                        "publish to crates.io" | "publish to nuget"
                    )
                })
        });
    let upload = if published {
        match exchange {
            "success" => "after-exchange",
            "skipped" => "token-fallback",
            _ => "unknown",
        }
    } else {
        "unconfirmed"
    };
    let at = login["completedAt"]
        .as_str()
        .or_else(|| job["completedAt"].as_str())
        .or_else(|| release["run"]["updated_at"].as_str());
    Some(json!({
        "job": c["job"], "job_id": job["id"], "version": release["version"],
        "head_sha": release["run"]["head_sha"], "at": at, "exchange": exchange, "upload": upload
    }))
}

/// Keep historical publication, workflow activation and registry settings independent.
pub fn annotate(item: &Package, row: &mut Value, release: &Value) {
    if row["readiness"]["state"] == "excluded" {
        return;
    }
    let evidence: Vec<_> = consumers(item)
        .filter_map(|c| observation(item, c, release))
        .collect();
    if item.audit.contains_key("authentication_consumers") {
        row["authentication_evidence"] = json!(evidence);
    }
    if item
        .authentication_gate
        .as_ref()
        .is_some_and(|g| !g.ineffective)
    {
        let state = row["authentication_gate"]["state"]
            .as_str()
            .unwrap_or("unknown");
        row["authentication_gate"]["selected_method"] = json!(match state {
            "enabled" => "oidc",
            "disabled" | "absent" => "token-fallback",
            _ => "unknown",
        });
        if row["readiness"]["state"] == "verified" {
            row["readiness"]["state"] =
                json!(
                    if incompatible(item, item.workflow.as_deref(), item.environment.as_deref())
                        .is_empty()
                    {
                        if item.trusted_publishing == Some(true)
                            && row["expected_version_exists"] == true
                            && release["version"].is_string()
                            && release["version"] == row["expected_version"]
                            && evidence.iter().any(|e| e["upload"] == "after-exchange")
                        {
                            "verified"
                        } else {
                            "enabled"
                        }
                    } else {
                        "partial"
                    }
                );
        }
        if row["readiness"]["state"] != "mismatch" {
            row["readiness"]["action"] = json!(guidance(item, None, None));
        }
    }
    if item.registry == Registry::Npm {
        if row["publisher_validation"] == "expired" && row["publisher_receipt"].is_null() {
            row["readiness"]["state"] = json!("expired");
            row["readiness"]["action"]=json!("Confirm expiry in npm settings. Only with authorization, recreate the exact publisher and verify the original tag within two days.");
        } else if row["readiness"]["state"] == "verified"
            && row["publisher_validation"] != "validated"
        {
            row["readiness"]["state"] = json!("identity-only");
            row["readiness"]["action"]=json!("Settings match. Verify the npm exchange and validation status. New publishers need a trusted publish within two days.");
        }
    }
    if item.registry != Registry::Npm || row["readiness"]["state"] != "inaccessible" {
        return;
    }
    let reason = item
        .publisher_settings_reason
        .as_deref()
        .unwrap_or_default();
    let (state, action) = if reason == "recently confirmed npm publisher"
        && item.publisher_settings_verified == Some(true)
    {
        let exchange = evidence.iter().find(|e| e["exchange"] != "skipped");
        let at = exchange
            .and_then(|e| crate::timestamps::parse(e["at"].as_str()?).ok())
            .map(|t| t.unix_timestamp_nanos() / 1_000_000);
        if at
            .zip(row["publisher_receipt"]["created"].as_i64())
            .is_some_and(|(t, v)| t < i128::from(v))
        {
            (
                "recently-confirmed",
                "The identity check predates the receipt. Verify on the next release.",
            )
        } else if exchange.is_some_and(|e| e["exchange"] == "failure") {
            ("conflict","The npm identity check failed. Compare its workflow and environment with the receipt.")
        } else if exchange.is_some() {
            (
                "recently-confirmed",
                "Matching npm identity check succeeded. Verify provenance on the next release.",
            )
        } else {
            (
                "recently-confirmed",
                "Local receipt only. Live publisher settings have not been confirmed.",
            )
        }
    } else if reason.starts_with("stale") {
        ("stale", reason)
    } else if reason.is_empty() {
        ("unavailable", "Live npm settings unavailable.")
    } else {
        return;
    };
    row["readiness"]["state"] = json!(state);
    row["readiness"]["action"] = json!(action);
}

pub(crate) fn reconcile_plan(
    inspection: &crate::model::Inspection,
    package: &Package,
    options: &crate::plan::PlanOptions,
) -> Option<crate::model::SetupPlan> {
    use crate::model::{PlanMode, SetupStep, StepKind};
    let gate = package.authentication_gate.as_ref()?;
    if !options.migrate
        || options.manual
        || package.registry != Registry::CratesIo
        || package.exists_on_registry != Some(true)
        || gate.value != "true"
        || gate.ineffective
        || options.workflow.is_some()
        || options.publisher_environment.is_some()
        || !consumers(package).any(|c| c["role"] == "upload")
        || consumers(package).any(|c| c["step_gate"] != true || c["id_token"] != true)
        || package
            .workflow_jobs
            .iter()
            .any(|id| !consumers(package).any(|c| c["job"] == id.as_str()))
        || !incompatible(
            package,
            package.workflow.as_deref(),
            package.environment.as_deref(),
        )
        .is_empty()
    {
        return None;
    }
    let mut opts = options.clone();
    opts.migrate = false;
    let mut plan = crate::plan::flow_plan(inspection, package, &opts);
    plan.oidc_publisher.as_ref()?;
    plan.mode = Some(PlanMode::Attach);
    plan.steps = vec![
        SetupStep::new(
            "crates-sign-in",
            "Verify crates.io sign-in",
            StepKind::Api,
            "Reuse the signed-in crates.io profile.",
        ),
        SetupStep::new(
            "reconcile-oidc-variable",
            &format!("Verify publisher and enable {}", gate.variable),
            StepKind::Api,
            "Read back the matching publisher before activating OIDC. Keep fallback secrets.",
        )
        .confirmed(),
        SetupStep::new(
            "crates-sign-out",
            "Finish crates.io session",
            StepKind::Api,
            "Respect the selected sign-out policy.",
        )
        .when("crates-signed-in"),
    ];
    Some(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn claims_and_observation_are_job_specific() {
        let mut item = Package::new(Registry::CratesIo, "demo".into(), None, "Cargo.toml".into());
        item.workflow = Some("rust.yml".into());
        item.environment = Some("release".into());
        item.workflow_jobs = vec!["ship".into()];
        item.authentication_gate = Some(crate::model::AuthenticationGate {
            variable: "TRUST".into(),
            value: "true".into(),
            ineffective: false,
        });
        let file = Workflow {
            name: "rust.yml".into(),
            contents: r"jobs:
  preflight:
    steps:
      - uses: rust-lang/crates-io-auth-action@v1
        if: vars.TRUST == 'true' && github.event_name != 'pull_request'
  verify:
    steps:
      - uses: rust-lang/crates-io-auth-action@v1
  ship:
    environment: release
    steps:
      - uses: rust-lang/crates-io-auth-action@v1
        name: Login
        if: vars.TRUST == 'true'
      - run: cargo publish
"
            .into(),
        };
        audit(std::slice::from_mut(&mut item), &[file]);
        assert!(guidance(&item, None, None).contains("preflight, verify"));
        assert!(consumers(&item).any(|c| c["excludes_pr"] == true));
        let release = json!({"workflow":"rust.yml","jobs":[{"name":"ship","steps":[{"name":"Login","conclusion":"skipped"},{"name":"Publish to Crates.io","conclusion":"success"}]}]});
        let mut row =
            json!({"authentication_gate":{"state":"enabled"},"readiness":{"state":"verified"}});
        annotate(&item, &mut row, &release);
        assert_eq!(row["readiness"]["state"], "partial");
        assert_eq!(
            row["authentication_evidence"][0]["upload"],
            "token-fallback"
        );
    }
    #[test]
    fn nuget_push_jobs_keep_key_fallback() {
        for login in ["nuget-login", "another"] {
            let text=format!("- uses: NuGet/login@v1\n  if: vars.NUGET_USER != ''\n- run: dotnet nuget push\n  env:\n    NUGET_API_KEY: vars.NUGET_USER == '' && secrets.NUGET_API_KEY || steps.{login}.outputs.NUGET_API_KEY");
            assert_eq!(
                crate::publishing_state::policy(&text, Registry::NuGet, true),
                "variable-gated-oidc-or-token"
            );
        }
    }
}
