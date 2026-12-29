//! Follow publishing dependencies without assigning composite actions their own OIDC subject.
use crate::{workflows::Workflow, Package, Registry};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

fn steps(root: &Path, list: &Value, seen: &mut BTreeSet<String>, out: &mut Vec<Value>) {
    for step in list.as_array().into_iter().flatten() {
        if step["if"] == false {
            continue;
        }
        out.push(step.clone());
        let Some(action) = step["uses"].as_str().and_then(local) else {
            continue;
        };
        if seen.len() >= 20 || !seen.insert(action.into()) {
            continue;
        }
        for name in ["action.yml", "action.yaml"] {
            let Ok(file) = root.join(action).join(name).canonicalize() else {
                continue;
            };
            if !file.starts_with(root) {
                continue;
            }
            if let Some(doc) = std::fs::read_to_string(file)
                .ok()
                .and_then(|s| serde_saphyr::from_str::<Value>(&s).ok())
            {
                steps(root, &doc["runs"]["steps"], seen, out);
            }
            break;
        }
    }
}

fn local(value: &str) -> Option<&str> {
    let path = value
        .strip_prefix("./")
        .or_else(|| value.strip_prefix("$/"))?;
    (!path.split('/').any(|part| part == "..") && !path.contains(['\\', ':'])).then_some(path)
}

type Subject = (String, Option<String>);
#[derive(Default)]
struct Audit {
    seen: BTreeSet<String>,
    logins: Vec<Subject>,
    gate: bool,
    conditional: bool,
}

impl Audit {
    fn visit(&mut self, root: &Path, docs: &BTreeMap<&str, Value>, file: &str, targets: &[String]) {
        let Some(jobs) = docs.get(file).and_then(|doc| doc["jobs"].as_object()) else {
            return;
        };
        for (key, job) in jobs {
            if (!targets.is_empty() && !targets.contains(key))
                || job["if"] == false
                || self.seen.len() >= 256
                || !self.seen.insert(format!("{file}/{key}"))
            {
                continue;
            }
            let needs = job["needs"]
                .as_str()
                .into_iter()
                .chain(
                    job["needs"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str),
                )
                .map(str::to_owned)
                .collect::<Vec<_>>();
            if !needs.is_empty() {
                self.visit(root, docs, file, &needs);
            }
            if let Some(called) = job["uses"]
                .as_str()
                .and_then(local)
                .and_then(|v| v.strip_prefix(".github/workflows/"))
            {
                self.visit(root, docs, called, &[]);
                continue;
            }
            let mut list = vec![];
            steps(root, &job["steps"], &mut BTreeSet::new(), &mut list);
            self.gate |= list.iter().any(|s| {
                s["continue-on-error"] != true
                    && ["name", "run"].iter().any(|field| {
                        s[*field].as_str().is_some_and(|value| {
                            let text = value.to_lowercase();
                            [
                                "check-nuget.sh",
                                "/api/v2/verifykey",
                                "packageverify",
                                "check package push scope",
                            ]
                            .iter()
                            .any(|word| text.contains(word))
                        })
                    })
            });
            if !list.iter().any(|s| {
                s["uses"]
                    .as_str()
                    .is_some_and(|v| v.to_lowercase().starts_with("nuget/login@"))
            }) {
                continue;
            }
            let env = &job["environment"];
            let subject = (
                file.to_owned(),
                env["name"]
                    .as_str()
                    .or_else(|| env.as_str())
                    .map(str::to_owned),
            );
            if !self.logins.contains(&subject) {
                self.logins.push(subject);
            }
            self.conditional |=
                crate::publishing_state::policy(&json!(list).to_string(), Registry::NuGet, true)
                    == "oidc-or-static-key";
        }
    }
}

pub(crate) fn audit(root: &Path, workflows: &[Workflow], packages: &mut [Package]) {
    if !packages.iter().any(|p| p.registry == Registry::NuGet) {
        return;
    }
    let docs = workflows
        .iter()
        .filter_map(|w| {
            Some((
                w.name.as_str(),
                serde_saphyr::from_str::<Value>(&w.contents).ok()?,
            ))
        })
        .collect();
    let mut scopes = BTreeMap::<Subject, BTreeSet<String>>::new();
    let mut audits = vec![];
    for item in packages
        .iter_mut()
        .filter(|p| p.registry == Registry::NuGet)
    {
        let Some(file) = &item.workflow else {
            continue;
        };
        let mut audit = Audit::default();
        audit.visit(root, &docs, file, &item.workflow_jobs);
        if audit.conditional && item.publishing_policy.as_deref() == Some("oidc-only") {
            item.publishing_policy = Some("oidc-or-static-key".into());
        }
        for subject in &audit.logins {
            scopes
                .entry(subject.clone())
                .or_default()
                .insert(item.name.clone());
        }
        if !audit.logins.is_empty() || audit.gate {
            audits.push((item, audit));
        }
    }
    for (item, audit) in audits {
        let logins = audit
            .logins
            .iter()
            .map(|key| json!({"workflow":key.0,"environment":key.1,"package_ids":scopes[key]}))
            .collect::<Vec<_>>();
        item.audit.insert("nuget_logins".into(), json!(logins));
        item.audit.insert("nuget_preflight".into(),json!({"exchange":"unknown","package_verify":if audit.gate{"unknown"}else{"not-detected"},"push":"unknown"}));
    }
}

#[cfg(test)]
mod tests {
    use super::{audit, json, Package, Registry, Workflow};

    #[test]
    fn caller_scopes_are_separate_and_preflight_is_shared() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("action.yml"),
            "runs:\n  steps:\n    - uses: NuGet/login@v1",
        )
        .unwrap();
        let mut workflows = vec![
            Workflow {
                name: "prepare-release.yml".into(),
                contents: "jobs:
  login:
    steps:
      - uses: NuGet/login@v1
        if: inputs.nuget-user != ''
      - run: scripts/check-nuget.sh
        env:
          KEY: steps.login.outputs.NUGET_API_KEY || (inputs.nuget-user == '' && secrets.KEY)"
                    .into(),
            },
            Workflow {
                name: "wrapper.yml".into(),
                contents: "jobs:\n  call:\n    uses: ./.github/workflows/prepare-release.yml"
                    .into(),
            },
        ];
        let mut packages = vec![];
        for (name, file) in [
            ("Platform.Memory", "csharp.yml"),
            ("Platform.Memory.TemplateLibrary", "deploy-cpp.yml"),
        ] {
            workflows.push(Workflow {
                name: file.into(),
                contents: "jobs:
  prepare:
    uses: $/.github/workflows/wrapper.yml
  unrelated:
    environment: unrelated
    steps:
      - uses: NuGet/login@v1
  publish:
    needs: [prepare]
    steps:
      - uses: ./."
                    .into(),
            });
            let mut item = Package::new(Registry::NuGet, name.into(), None, String::new());
            item.workflow = Some(file.into());
            item.workflow_jobs = vec!["publish".into()];
            item.publishing_policy = Some("oidc-only".into());
            packages.push(item);
        }
        audit(
            &root.path().canonicalize().unwrap(),
            &workflows,
            &mut packages,
        );
        let shared = json!({"workflow":"prepare-release.yml","environment":null,"package_ids":["Platform.Memory","Platform.Memory.TemplateLibrary"]});
        let base = json!({"username":"profile","package_owner":"LinksPlatform","operations":["package:pushversion"],"organization":"linksplatform","repository":"Memory","owner_id":"12","repository_id":"34"});
        for item in packages {
            assert_eq!(
                item.publishing_policy.as_deref(),
                Some("oidc-or-static-key")
            );
            assert_eq!(
                item.audit["nuget_preflight"],
                json!({"exchange":"unknown","package_verify":"unknown","push":"unknown"})
            );
            let caller =
                json!({"workflow":item.workflow,"environment":null,"package_ids":[item.name]});
            assert_eq!(item.audit["nuget_logins"], json!([shared, caller]));
            assert!(crate::nuget_policy::targets(&base, &base, &item).is_err());
            let targets =
                crate::nuget_policy::targets(&base, &json!({"policies":[shared,caller]}), &item)
                    .unwrap();
            assert_eq!(targets[0]["package_ids"], shared["package_ids"]);
            assert_eq!(targets[1]["package_ids"], caller["package_ids"]);
        }
    }
}
