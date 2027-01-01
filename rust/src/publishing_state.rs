//! Release authentication evidence is scoped to each executable publishing job.
use crate::{
    publishers::{
        child_block, child_indent, grants_id_token, job_publishes, only_called, parse_workflow,
        ParsedWorkflow,
    },
    workflows::Workflow,
    Registry,
};
use regex::Regex;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
fn rx(pattern: &str) -> Regex {
    crate::publishers::regex(pattern)
}
const NPM_PUBLISH: &str = r"\b(?:(?:npm|pnpm|bun|yarn)\s+(?:publish\b|run\s+\S+)|(?:node|bun|yarn|pnpm)\s+[^\n]*(?:publish|release))";
const GATED_CARGO_FALLBACK: &str = r#"(?:outputs\.token\s*\|\|\s*\(*|LEGACY_CARGO_TOKEN:\s*\$\{\{\s*)\s*vars\.\w+\s*==\s*['"]false['"]\s*&&\s*\(*\s*secrets\.CARGO_(?:REGISTRY_)?TOKEN\b"#;
/// Report missing OIDC or fallback, independently of last release provenance.
#[must_use]
pub fn publishing_policy(root: &Path, workflows: &[Workflow], registry: Registry) -> String {
    publishing_policies(root, workflows, registry).0
}
/// The policy of every publishing job, with the authentication facts of the
/// jobs whose OIDC exchange a repository variable gates.
#[must_use]
pub fn publishing_policies(
    root: &Path,
    workflows: &[Workflow],
    registry: Registry,
) -> (String, Vec<AuthenticationFacts>) {
    let parsed: BTreeMap<_, _> = workflows
        .iter()
        .map(|workflow| (workflow.name.clone(), parse_workflow(&workflow.contents)))
        .collect();
    let mut policies = BTreeSet::new();
    let mut gates = Vec::new();
    for workflow in workflows {
        if !only_called(&parsed[&workflow.name].header) {
            visit(
                root,
                &parsed,
                &workflow.name,
                registry,
                None,
                &mut BTreeSet::new(),
                &mut (&mut policies, &mut gates),
            );
        }
    }
    let policy = if policies.len() == 1 {
        policies.first().expect("one policy").to_string()
    } else if policies.is_empty() {
        "authentication-unverified".into()
    } else {
        "mixed-authentication".into()
    };
    (policy, gates)
}
fn visit(
    root: &Path,
    parsed: &BTreeMap<String, ParsedWorkflow>,
    name: &str,
    registry: Registry,
    caller: Option<bool>,
    seen: &mut BTreeSet<String>,
    found: &mut (&mut BTreeSet<&'static str>, &mut Vec<AuthenticationFacts>),
) {
    if !seen.insert(name.into()) {
        return;
    }
    let Some(workflow) = parsed.get(name) else {
        return;
    };
    let workflow_grant = grants_id_token(child_block(&workflow.header, 0, "permissions").as_ref());
    for job in &workflow.jobs {
        let own = grants_id_token(
            child_block(&job.lines, child_indent(&job.lines), "permissions").as_ref(),
        )
        .or(workflow_grant);
        let grant = caller.map_or_else(
            || own.unwrap_or(false),
            |caller| caller && own.unwrap_or(true),
        );
        let call = rx(r#"^\s*uses:\s*["']?\./\.github/workflows/([\w.-]+\.ya?ml)"#);
        if let Some(called) = job.lines.iter().find_map(|line| call.captures(line)) {
            visit(
                root,
                parsed,
                &called[1],
                registry,
                Some(grant),
                &mut seen.clone(),
                found,
            );
        } else if job_publishes(root, workflow, job, registry) {
            let text = workflow
                .header
                .iter()
                .chain(&job.lines)
                .cloned()
                .collect::<Vec<_>>()
                .join("\n");
            let facts = authentication_facts(&text, registry);
            if facts.gate.is_some() {
                found.1.push(facts);
            }
            let native = (registry == Registry::Npm && grant).then(|| {
                let defaults = job
                    .lines
                    .iter()
                    .take_while(|line| !line.trim_start().starts_with("steps:"));
                split_steps(&text).iter().any(|step| {
                    rx(r"NODE_AUTH_TOKEN\s*:\s*\$\{\{\s*secrets\.").is_match(step)
                        && job_publishes(
                            root,
                            workflow,
                            &crate::publishers::Job {
                                name: String::new(),
                                lines: defaults
                                    .clone()
                                    .cloned()
                                    .chain(step.lines().map(str::to_owned))
                                    .collect(),
                            },
                            registry,
                        )
                })
            });
            let mut policy = resolved_policy(&text, registry, grant, native);
            if grant && matches!(registry, Registry::NuGet | Registry::PyPi) {
                for script in crate::publishers::script_references(&job.lines) {
                    if text.split_once(&script).is_some_and(|(_, suffix)| {
                        rx(r#"^["']?\s+(pypi|nuget)\b"#)
                            .captures(suffix)
                            .is_some_and(|m| m[1] == registry.to_string())
                    }) && crate::publishers::read_inside(root, &[String::new()], &script)
                        .is_some_and(|s| {
                            s.contains("exchangeTrustedCredential")
                                && s.contains("fallback")
                                && s.contains("process.argv")
                        })
                    {
                        policy = "oidc-with-token-fallback";
                    }
                }
            }
            if registry == Registry::PyPi {
                let mut fallbacks = Vec::new();
                if policy == "token-if-nonempty-otherwise-oidc" {
                    let block = child_block(&job.lines, child_indent(&job.lines), "environment");
                    let environment = crate::publishers::environment_name(block.as_ref());
                    let unresolved = caller.is_some() || (block.is_some() && environment.is_none());
                    let password = rx(r#"password:\s*["']?\$\{\{\s*secrets\.(\w+)\s*\}\}"#);
                    for step in split_steps(&job.lines.join("\n")) {
                        if step.contains("pypa/gh-action-pypi-publish@") {
                            if let Some(secret) = password.captures(step) {
                                fallbacks.push(serde_json::json!({
                                    "workflow": name, "job": job.name, "policy": policy,
                                    "secret": &secret[1], "environment": environment,
                                    "unresolved": unresolved, "availability": "unknown",
                                    "selected_method": "unknown"
                                }));
                            }
                        }
                    }
                }
                found.1.push(AuthenticationFacts {
                    fallbacks,
                    path: Some(format!("{name}/{}: {policy}", job.name)),
                    ..Default::default()
                });
            }
            found.0.insert(policy);
        }
    }
}
pub(crate) fn policy(text: &str, registry: Registry, grant: bool) -> &'static str {
    resolved_policy(text, registry, grant, None)
}

fn nuget_gate(text: &str) -> bool {
    rx(r#"(?i)vars\.NUGET_USER\s*==\s*['"]{2}\s*&&\s*secrets\.NUGET_API_KEY\s*\|\|\s*steps\.[\w-]+\.outputs\.NUGET_API_KEY\b"#).is_match(text)
}

fn resolved_policy(
    text: &str,
    registry: Registry,
    grant: bool,
    native: Option<bool>,
) -> &'static str {
    if grant
        && matches!(registry, Registry::CratesIo | Registry::NuGet)
        && (if registry == Registry::NuGet {
            rx(r"(?i)secrets\.NUGET_|outputs\.NUGET_API_KEY.*secrets\.").is_match(text)
                && (!text.contains("inputs.nuget-user") || text.contains("vars.NUGET_USER"))
        } else {
            text.contains("secrets.CARGO_")
        })
        && rx(r"outputs\.(?:token|NUGET_API_KEY)").is_match(text)
    {
        let steps = split_steps(text);
        if steps.iter().enumerate().any(|(i, step)| {
            rx(r"(?i)crates-io-auth-action@|NuGet/login@").is_match(step)
                && !rx(r"\bif:\s*(?:\$\{\{\s*)?false\b").is_match(step)
                && (!rx(r"(?m)continue-on-error:\s*true\s*$").is_match(step)
                    || steps[i + 1..].iter().any(|next| {
                        next.contains("outputs.")
                            && rx(r#"if:.*\.outcome\s*==\s*['"]success"#).is_match(next)
                    }))
        }) {
            return if text.contains("vars.") {
                "variable-gated-oidc-or-token"
            } else {
                "oidc-authentication-blocking"
            };
        }
    }
    if registry == Registry::NuGet {
        let oidc = grant && text.contains("NuGet/login@");
        if oidc && nuget_gate(text) {
            return "variable-gated-oidc-with-token-fallback";
        }
        if oidc
            && rx(r#"(?i)(?:inputs\.nuget-user|vars\.NUGET_USER)\s*!=\s*['"]{2}"#).is_match(text)
            && rx(r#"(?i)outputs\.NUGET_API_KEY\s*\|\|\s*(?:\((?:inputs\.nuget-user|vars\.NUGET_USER)\s*==\s*['"]{2}\s*&&\s*)?(?:inputs|secrets)\.[\w-]+"#).is_match(text)
            && !rx(r"continue-on-error:\s*true").is_match(text)
        {
            return "oidc-or-static-key";
        }
        let fallback = rx(r"PRM_NUGET_FALLBACK:\s*\$\{\{\s*secrets\.[\w]+").is_match(text);
        return if oidc
            && ((fallback && rx(r"continue-on-error:\s*true").is_match(text))
                || rx(r"outputs\.\w+\s*\|\|\s*(?:inputs|secrets)\.").is_match(text))
        {
            "oidc-with-token-fallback"
        } else if oidc {
            "oidc-only"
        } else if rx(r"secrets\.[\w]+").is_match(text) {
            "token-only"
        } else {
            "authentication-unverified"
        };
    }
    let token = rx(r"secrets\.(?:CARGO_(?:REGISTRY_)?TOKEN|NPM_(?:AUTH_)?TOKEN|NODE_AUTH_TOKEN|PYPI_(?:API_)?TOKEN)").is_match(text);
    let oidc = grant
        && match registry {
            Registry::CratesIo => rx(r"(?m)^[ \t]*- ").split(text).any(|step| {
                step.contains("crates-io-auth-action@")
                    && !rx(r"(?s)\bif:\s*(?:\$\{\{\s*)?false\b").is_match(step)
                    && !rx(r#"(?s)\bif:.*\bvars\.\w+\s*==\s*['"]true['"]"#).is_match(step)
            }),
            Registry::PyPi => text.contains("pypa/gh-action-pypi-publish@"),
            _ => native.is_some() || rx(NPM_PUBLISH).is_match(text),
        };
    let fallback = if registry == Registry::CratesIo {
        rx(GATED_CARGO_FALLBACK).is_match(text)
            || rx(r"outputs\.token\s*\|\|\s*secrets\.").is_match(text)
                && (rx(r"continue-on-error:\s*true").is_match(text)
                    || rx(r#"vars\.\w+\s*!=\s*['"]true['"]"#).is_match(text))
    } else {
        rx(r"continue-on-error:\s*true").is_match(text) && text.contains("outcome == 'failure'")
    };
    let facts = authentication_facts(text, registry);
    if facts.password_always_token {
        // `vars.FLAG == 'true' && '' || secrets.TOKEN` always yields the token:
        // '' is falsy in GitHub expressions, so the flag never selects OIDC.
        return if token {
            "token-only"
        } else {
            "authentication-unverified"
        };
    }
    if registry == Registry::PyPi
        && oidc
        && rx(r#"password:\s*["']?\$\{\{\s*secrets\.\w+\s*\}\}"#).is_match(text)
    {
        return "token-if-nonempty-otherwise-oidc";
    }
    if grant && token && facts.gate.is_some() && facts.shell_fallback {
        return "variable-gated-oidc-with-token-fallback";
    }
    if oidc && ((token && fallback) || native.unwrap_or(facts.npm_native)) {
        "oidc-with-token-fallback"
    } else if oidc {
        "oidc-only"
    } else if token {
        "token-only"
    } else {
        "authentication-unverified"
    }
}

pub use crate::model::AuthenticationGate;
/// Actual credential-selection semantics of a publishing job.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AuthenticationFacts {
    /// Job-scoped credential selection.
    pub path: Option<String>,
    /// Optional `PyPI` passwords scoped to the job.
    pub fallbacks: Vec<serde_json::Value>,
    pub gate: Option<AuthenticationGate>,
    pub shell_fallback: bool,
    pub password_always_token: bool,
    pub npm_native: bool,
}
/// Actual credential-selection semantics of a publishing job, kept apart from
/// publisher registration and historical trusted uploads.
#[must_use]
pub fn authentication_facts(text: &str, registry: Registry) -> AuthenticationFacts {
    let mut facts = AuthenticationFacts::default();
    let steps: Vec<&str> = split_steps(text);
    let auth = steps.iter().find(|step| match registry {
        Registry::CratesIo => step.contains("crates-io-auth-action@"),
        Registry::NuGet => step.contains("NuGet/login@"),
        _ => false,
    });
    if registry == Registry::NuGet && auth.is_some() && nuget_gate(text) {
        facts.gate = Some(AuthenticationGate {
            variable: "NUGET_USER".into(),
            value: "nonempty".into(),
            ineffective: false,
        });
    } else if let Some(gate) =
        auth.and_then(|step| rx(r#"(?s)\bif:.*\bvars\.(\w+)\s*==\s*['"]true['"]"#).captures(step))
    {
        facts.gate = Some(AuthenticationGate {
            variable: gate[1].to_string(),
            value: "true".into(),
            ineffective: false,
        });
    }
    facts.shell_fallback =
        rx(r"outputs\.token\s*\|\|\s*secrets\.|\$\{\w*OIDC\w*:-\$\w+\}").is_match(text);
    if registry == Registry::PyPi {
        let password = rx(r"(?m)^\s*password\s*:\s*(.+)$")
            .captures(text)
            .map_or(String::new(), |found| found[1].to_string());
        if let Some(flag) = rx(r#"vars\.(\w+)\s*==\s*['"]true['"]\s*&&\s*''\s*\|\|\s*secrets\.\w+"#)
            .captures(&password)
        {
            facts.password_always_token = true;
            facts.gate = Some(AuthenticationGate {
                variable: flag[1].to_string(),
                value: "true".into(),
                ineffective: true,
            });
        }
    }
    if registry == Registry::Npm {
        // npm 11.5.1+ tries the OIDC exchange itself and falls back to the
        // configured token, so a job with both needs no separate fallback step.
        facts.npm_native = steps.iter().any(|step| {
            rx(NPM_PUBLISH).is_match(step)
                && rx(r"NODE_AUTH_TOKEN\s*:\s*\$\{\{\s*secrets\.").is_match(step)
        });
    }
    facts
}
/// Split text before each line that starts a YAML sequence item, as the JS
/// lookahead split `/(?=^[ \t]*- )/m` does.
fn split_steps(text: &str) -> Vec<&str> {
    let starts: Vec<usize> = rx(r"(?m)^[ \t]*- ")
        .find_iter(text)
        .map(|found| found.start())
        .filter(|start| *start > 0)
        .collect();
    let mut parts = Vec::new();
    let mut from = 0;
    for start in starts {
        parts.push(&text[from..start]);
        from = start;
    }
    parts.push(&text[from..]);
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_and_grouped_publishing_policies() {
        let action = "- uses: pypa/gh-action-pypi-publish@release/v1";
        assert_eq!(policy(action, Registry::PyPi, true), "oidc-only");
        assert_eq!(
            policy(
                &format!("{action}\n  password: ${{{{ secrets.PYPI_API_TOKEN }}}}"),
                Registry::PyPi,
                true
            ),
            "token-if-nonempty-otherwise-oidc"
        );
        assert_eq!(
            policy("- run: bun scripts/publish-to-npm.mjs", Registry::Npm, true),
            "oidc-only"
        );
        for command in ["node scripts/publish-to-npm.mjs", "npm run deploy"] {
            let text = format!(
                "- run: {command}\n  env:\n    NODE_AUTH_TOKEN: ${{{{ secrets.NPM_TOKEN }}}}"
            );
            assert_eq!(
                policy(&text, Registry::Npm, true),
                "oidc-with-token-fallback"
            );
            assert_eq!(policy(&text, Registry::Npm, false), "token-only");
        }
        let text = "- uses: rust-lang/crates-io-auth-action@v1\n  if: vars.CRATES_IO_TRUSTED_PUBLISHING != 'false'\n- run: cargo publish\n  env:\n    CARGO_REGISTRY_TOKEN: ${{ steps.crates_auth.outputs.token || (vars.CRATES_IO_TRUSTED_PUBLISHING == 'false' && (secrets.CARGO_REGISTRY_TOKEN || secrets.CARGO_TOKEN) || '') }}";
        assert_eq!(
            policy(text, Registry::CratesIo, true),
            "variable-gated-oidc-or-token"
        );
    }
}
