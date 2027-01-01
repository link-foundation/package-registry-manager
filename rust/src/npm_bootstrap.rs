//! Check the release workflow before the first public npm upload.
use crate::model::{Package, RepositoryInfo};
use serde_json::{json, Map, Value};

pub(crate) fn requirements(item: &mut Package, jobs: &Map<String, Value>) {
    let mut required = std::collections::BTreeMap::new();
    for id in &item.workflow_jobs {
        let Some(job) = jobs.get(id) else {
            continue;
        };
        let condition = job["if"]
            .as_str()
            .unwrap_or_default()
            .replace(char::is_whitespace, "")
            .replace('"', "'")
            .replace("['", ".")
            .replace("']", "");
        let needs = &job["needs"];
        for key in needs
            .as_array()
            .map_or_else(|| vec![needs], |a| a.iter().collect())
            .into_iter()
            .filter_map(Value::as_str)
        {
            let label = jobs
                .get(key)
                .and_then(|j| j["name"].as_str())
                .unwrap_or(key)
                .split("${{")
                .next()
                .unwrap_or(key)
                .trim_end_matches([' ', '(', ':', '-']);
            let strict = !["always(", "cancelled(", "failure("]
                .iter()
                .any(|c| condition.contains(c))
                || condition.contains(&format!("needs.{key}.result=='success'"));
            if strict || !required.contains_key(key) {
                required.insert(
                    key,
                    json!({"key":key,"label":if label.is_empty(){key}else{label},"strict":strict}),
                );
            }
        }
    }
    if !required.is_empty() {
        item.audit.insert(
            "release_prerequisites".into(),
            json!(required.into_values().collect::<Vec<_>>()),
        );
    }
}

/// Inspect the push run at the checkout commit. Unknown evidence blocks upload.
#[must_use]
pub fn blocker(
    item: &Package,
    repo: &RepositoryInfo,
    workflow: Option<&str>,
    worktree: Option<&str>,
) -> Option<String> {
    item.audit.get("release_prerequisites")?;
    let slug = repo
        .github_owner
        .as_ref()
        .zip(repo.github_repository.as_ref())
        .map(|(o, n)| format!("{o}/{n}"));
    let input =
        json!({"item":item,"root":repo.root,"slug":slug,"workflow":workflow,"worktree":worktree});
    let code = concat!(
        include_str!("npm-release-checks.mjs"),
        "\nconsole.log(checkRelease(JSON.parse(process.argv[1]))??'');"
    );
    match std::process::Command::new("node")
        .args(["--input-type=module", "-e", code, &input.to_string()])
        .output()
    {
        Ok(out) if out.status.success() => {
            let message = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            (!message.is_empty()).then_some(message)
        }
        _ => Some(
            "Required release checks unavailable. Install Node and gh before bootstrap.".into(),
        ),
    }
}

pub(crate) fn staging(item: &Package) -> bool {
    item.registry == crate::Registry::Npm
        && std::env::var("PRM_NPM_STAGE").is_ok_and(|v| v == item.name)
}
pub(crate) fn steps(
    item: &Package,
    mut steps: Vec<crate::model::SetupStep>,
) -> Vec<crate::model::SetupStep> {
    use crate::model::{SetupStep, StepKind};
    let stage = staging(item);
    if !stage && !item.audit.contains_key("release_prerequisites") {
        return steps;
    }
    let index = steps
        .iter()
        .position(|s| s.id == "sign-in")
        .expect("npm login");
    let check = if stage {
        SetupStep::new(
            "check-stage-pin",
            "Check the reviewed staging revision",
            StepKind::Check,
            "Require PRM_REVIEWED_NPM_BUILD, PRM_NPM_ACTOR and npm 12.",
        )
    } else {
        SetupStep::new("check-release-tests","Require passing release checks at the reviewed SHA",StepKind::Check,"Prepare the workflow and repository settings now. A public upload requires passing release jobs. Publisher registration requires a live package.")
    };
    steps.insert(index, check.when("package-missing"));
    if stage {
        let index = steps
            .iter()
            .position(|s| s.id == "first-publish")
            .expect("npm publish");
        let publish = &mut steps[index];
        publish.id = "stage-publish".into();
        publish.title =
            "Stage for review only. npm creates a public 0.0.0-stage placeholder".into();
        let note="The candidate remains unpublished. No approval or release retry. Validate a new publisher by a successful trusted publish within two days or recreate it.";
        publish.description = note.into();
        publish
            .command
            .as_mut()
            .expect("npm command")
            .args
            .insert(0, "stage".into());
        steps.insert(
            index + 1,
            SetupStep::new(
                "verify-stage",
                "Read back the authenticated pending stage",
                StepKind::Check,
                note,
            ),
        );
        steps.retain(|s| {
            !matches!(
                s.id.as_str(),
                "wait-for-registry"
                    | "inspect-release-run"
                    | "read-release-failure"
                    | "rerun-release"
                    | "audit-token-secrets"
                    | "confirm-oidc-cleanup"
                    | "delete-token-secret"
                    | "trigger-release"
                    | "find-release-run"
                    | "watch-release"
                    | "verify-oidc-release"
                    | "confirm-provenance"
            )
        });
    }
    steps
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_and_indexed_success_conditions_require_tests() {
        for condition in [
            "!cancelled() && needs.test.result=='success'",
            "always() && needs['test'].result == 'success'",
        ] {
            let mut item = Package::new(
                crate::Registry::Npm,
                "app".into(),
                None,
                "package.json".into(),
            );
            item.workflow_jobs = vec!["release".into()];
            let jobs = json!({"release":{"needs":"test","if":condition}});
            requirements(&mut item, jobs.as_object().unwrap());
            assert_eq!(item.audit["release_prerequisites"][0]["strict"], true);
        }
    }
}
