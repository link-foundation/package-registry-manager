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
pub(crate) fn expand(root: &Path, workflow: &mut Workflow) {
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

pub(crate) fn operation(item: &mut Package, workflows: &[Workflow]) {
    if !matches!(item.registry, Registry::Npm | Registry::MavenCentral) {
        return;
    }
    let Some(selected) = workflows
        .iter()
        .find(|w| Some(&w.name) == item.workflow.as_ref())
    else {
        return;
    };
    let lines = parse_workflow(&selected.contents)
        .jobs
        .into_iter()
        .filter(|job| item.workflow_jobs.contains(&job.name))
        .flat_map(|job| executable_lines(&job.lines))
        .collect::<Vec<_>>()
        .join("\n");
    if (item.registry == Registry::Npm && lines.contains("npm stage publish"))
        || (item.registry == Registry::MavenCentral && lines.contains("publishToMavenCentral"))
    {
        let operation = if lines.contains("npm publish") {
            "direct-and-stage"
        } else {
            "stage"
        };
        item.audit
            .insert("publish_operation".into(), operation.into());
    }
}
