//! Resolve publisher evidence before scoping a workflow to individual packages.
use super::{executable_lines, indent_of, parse_workflow, read_inside, regex, Registry, Workflow};
use crate::model::Package;
use std::{collections::BTreeMap, path::Path};

pub(super) fn permission_aliases(contents: &str) -> String {
    if !contents.contains("permissions: &") && !contents.contains("permissions: *") {
        return contents.into();
    }
    let lines: Vec<_> = contents.lines().collect();
    let marker = regex(r"^(\s*)permissions:\s*([&*])([\w-]+)\s*(.*)");
    let mut grants = BTreeMap::new();
    let mut output = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        let Some(fields) = marker.captures(line) else {
            output.push((*line).to_owned());
            continue;
        };
        let indent = indent_of(line);
        let grant = if &fields[2] == "&" {
            let grant = if fields[4].is_empty() {
                lines[i + 1..]
                    .iter()
                    .take_while(|s| s.trim().is_empty() || indent_of(s) > indent)
                    .any(|s| super::NESTED_ID_TOKEN.is_match(s.trim()))
            } else {
                &fields[4] == "write-all" || super::INLINE_ID_TOKEN.is_match(&fields[4])
            };
            grants.insert(fields[3].to_owned(), grant);
            grant
        } else {
            grants.get(&fields[3]).copied().unwrap_or(false)
        };
        let value = if grant { "{id-token: write}" } else { "{}" };
        output.push(format!("{}permissions: {value}", &fields[1]));
    }
    output.join("\n")
}

/// Expand only checkout-local composite actions, with bounded recursion and size.
pub fn expand(root: &Path, workflow: &mut Workflow) {
    fn nested(
        root: &Path,
        text: &str,
        local: &regex::Regex,
        depth: usize,
        remaining: &mut usize,
    ) -> Option<String> {
        if depth == 8 || *remaining == 0 {
            return Some(text.to_owned());
        }
        let mut output = String::new();
        for line in text.lines() {
            output.push_str(line);
            output.push('\n');
            let Some(fields) = local.captures(line) else {
                continue;
            };
            if fields[3].starts_with(".github/workflows/") || *remaining == 0 {
                continue;
            }
            *remaining -= 1;
            let Some(action) = ["yml", "yaml"].iter().find_map(|ext| {
                read_inside(
                    root,
                    &[String::new()],
                    &format!("{}/action.{ext}", &fields[3]),
                )
            }) else {
                continue;
            };
            if !action.contains("composite") {
                continue;
            }
            let Some((_, steps)) = action.split_once("steps:") else {
                continue;
            };
            let steps = nested(root, steps, local, depth + 1, remaining)?;
            let pad = steps
                .lines()
                .find(|s| !s.trim().is_empty())
                .map_or(0, indent_of);
            let indent =
                fields[1]
                    .len()
                    .saturating_sub(if fields.get(2).is_some() { 0 } else { 2 });
            for step in steps.lines().filter(|s| !s.trim().is_empty()) {
                if indent_of(step) < pad {
                    break;
                }
                output.push_str(&" ".repeat(indent));
                output.push_str(&step[pad..]);
                output.push('\n');
                if output.len() > 1_048_576 {
                    return None;
                }
            }
        }
        Some(output)
    }
    let local = regex(r#"^(\s*)(-\s+)?uses:\s*['"]?[.$]/([\w./-]+)['"]?\s*$"#);
    let mut remaining = 64;
    if workflow.contents.contains("uses:") {
        if let Some(expanded) = nested(root, &workflow.contents, &local, 0, &mut remaining) {
            workflow.contents = expanded;
        }
    }
}

pub fn operation(root: &Path, item: &mut Package, workflows: &[Workflow]) {
    if item.registry == Registry::Swiftpm
        && item.workflow.is_none()
        && item.workflow_candidates.is_empty()
    {
        swift_export(root, item, workflows);
        return;
    }
    if !matches!(item.registry, Registry::Npm | Registry::MavenCentral) {
        return;
    }
    let stage = regex(r"\bnpm\s+stage\s+publish\b");
    let direct = regex(
        r"\b(?:npm|pnpm|changeset)\s+(?:-r\s+|--recursive\s+)?publish\b|JS-DevTools/npm-publish",
    );
    let mut stages = false;
    let mut publishes = false;
    for workflow in workflows {
        let parsed = parse_workflow(&workflow.contents);
        for job in &parsed.jobs {
            let target = format!("{} -> {}", workflow.name, job.name);
            let caller = item.workflow.as_ref() == Some(&workflow.name)
                && item.workflow_jobs.contains(&job.name);
            let nested = item
                .workflow_callees
                .iter()
                .any(|chain| chain == &target || chain.ends_with(&format!(" -> {target}")));
            if !caller && !nested {
                continue;
            }
            let matches = |pattern| {
                super::job::matches_commands(
                    root,
                    &parsed,
                    job,
                    &executable_lines(&job.lines),
                    None,
                    pattern,
                )
            };
            if item.registry == Registry::Npm {
                stages |= matches(&stage);
                publishes |= matches(&direct);
            } else {
                stages |= executable_lines(&job.lines)
                    .iter()
                    .any(|line| line.contains("publishToMavenCentral"));
            }
        }
    }
    if stages {
        let operation = if publishes {
            "direct-and-stage"
        } else {
            "stage"
        };
        item.audit
            .insert("publish_operation".into(), operation.into());
    }
}

// An exported subtree has a different Swift package identity from the root.
fn swift_export(root: &Path, item: &mut Package, workflows: &[Workflow]) {
    let directory = item.manifest.rsplit_once('/').map(|(dir, _)| dir);
    let literals = regex(r#"(?m)^([A-Z_]+)\s*=\s*["']([\w./-]+)["']"#);
    let tag = regex(r#"refs/tags/|["']tag["']"#);
    let push = regex(r#"["'](?:push|release)["']"#);
    let slug = regex(r"^[\w.-]+/[\w.-]+$");
    let mut found = BTreeMap::new();
    for workflow in workflows {
        for job in parse_workflow(&workflow.contents).jobs {
            let lines = executable_lines(&job.lines);
            for script in super::script_references(&lines) {
                if !Path::new(&script)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("py"))
                    || !script.contains("swift")
                    || !lines
                        .iter()
                        .any(|line| line.contains(&format!("{script} publish")))
                {
                    continue;
                }
                let Some(source) = read_inside(root, &[String::new()], &script) else {
                    continue;
                };
                if !tag.is_match(&source) || !push.is_match(&source) {
                    continue;
                }
                let values = literals
                    .captures_iter(&source)
                    .map(|c| (c[1].to_owned(), c[2].to_owned()))
                    .collect::<BTreeMap<_, _>>();
                let target = if let Some(dir) = directory {
                    let Some(repository) = values.iter().find_map(|(key, value)| {
                        let prefix = key.strip_suffix("_PATH")?;
                        if value != dir {
                            return None;
                        }
                        values
                            .get(&format!("{prefix}_REPOSITORY"))
                            .filter(|v| slug.is_match(v))
                    }) else {
                        continue;
                    };
                    Some(repository.clone())
                } else {
                    None
                };
                let entry = found
                    .entry(workflow.name.clone())
                    .or_insert_with(|| (Vec::new(), target));
                entry.0.push(job.name.clone());
            }
        }
    }
    if found.len() == 1 {
        if let Some((name, (jobs, target))) = found.pop_first() {
            item.workflow = Some(name);
            item.workflow_jobs = jobs;
            if let Some(repo) = target {
                item.audit
                    .insert("distribution_repository".into(), repo.into());
            }
        }
    } else {
        item.workflow_candidates = found.into_keys().collect();
    }
}
