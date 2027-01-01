//! Manifest-specific executable publishing steps for wrapper packages.
use crate::model::{package_directory, Package, Registry};
use crate::publishers::{executable_lines, parse_workflow, script_references};
use crate::source_code::command_position;
use crate::workflows::Workflow;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

#[derive(Default)]
pub(crate) struct NpmCoverage {
    members: BTreeSet<String>,
    roots: BTreeMap<String, String>,
    commands: BTreeSet<String>,
    sources: BTreeMap<String, BTreeSet<String>>,
}

fn npm_stem(name: &str) -> String {
    name.trim_start_matches('@').replace('/', "-")
}

impl NpmCoverage {
    pub(crate) fn new(root: &Path, workflows: &[Workflow], packages: &[Package]) -> Self {
        let mut coverage = Self::default();
        let manifest = crate::publishers::read_inside(root, &[String::new()], "package.json")
            .and_then(|text| {
                serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}')).ok()
            })
            .unwrap_or_default();
        let workspaces = &manifest["workspaces"];
        let globs = workspaces
            .get("packages")
            .unwrap_or(workspaces)
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(serde_json::Value::as_str)
            .map(|pattern| {
                (
                    pattern.starts_with('!'),
                    crate::skips::glob_expression(pattern.trim_start_matches('!')),
                )
            })
            .collect::<Vec<_>>();
        for package in packages
            .iter()
            .filter(|p| p.registry == Registry::Npm && p.publishable)
        {
            let dir = package_directory(&package.manifest);
            coverage
                .sources
                .entry(npm_stem(&package.name))
                .or_default()
                .insert(dir.to_owned());
            if globs
                .iter()
                .rev()
                .find(|(_, pattern)| pattern.is_match(dir))
                .is_some_and(|(exclude, _)| !exclude)
            {
                coverage.members.insert(dir.to_owned());
            }
        }
        for workflow in workflows {
            for job in parse_workflow(&workflow.contents).jobs {
                for file in script_references(&executable_lines(&job.lines)) {
                    if let Some(dir) = crate::publishers::read_inside(root, &[String::new()], &file)
                        .and_then(|text| crate::publishers::script_directory(&text))
                    {
                        coverage.roots.insert(file, dir);
                    }
                }
            }
        }
        if !coverage.members.is_empty() {
            for workflow in workflows {
                for job in parse_workflow(&workflow.contents).jobs {
                    coverage.commands.extend(executable_lines(&job.lines));
                }
            }
            coverage
                .commands
                .retain(|line| crate::publishers::workspace_publisher(root, line));
        }
        coverage
    }
}

fn working(lines: &[String]) -> Option<String> {
    let pattern =
        crate::publishers::regex(r#"^\s*(?:-\s+)?working-directory\s*:\s*['"]?([\w./-]+)"#);
    lines
        .iter()
        .filter_map(|line| pattern.captures(line).map(|value| value[1].to_owned()))
        .next_back()
}

fn ancestor(cwd: &str, child: &str) -> bool {
    child != cwd && (cwd == "." || child.starts_with(&format!("{cwd}/")))
}

/// A step running in a parent directory publishes this package only when it
/// names it, as in `cargo publish -p name` or a shell function invoked with the
/// name, or reads its manifest by path.
fn names_package(package: &Package, text: &str, cwd: &str) -> bool {
    let relative = if cwd == "." {
        package.manifest.as_str()
    } else {
        package.manifest.get(cwd.len() + 1..).unwrap_or_default()
    };
    let before = |c: char| c.is_ascii_alphanumeric() || c == '_' || matches!(c, '.' | '/' | '-');
    let after = |c: char| {
        c.is_ascii_alphanumeric()
            || matches!(c, '_' | '-')
            || (package.registry == Registry::NuGet && c == '.')
    };
    [package.name.as_str(), relative]
        .into_iter()
        .filter(|token| !token.is_empty())
        .any(|token| {
            text.match_indices(token).any(|(start, _)| {
                !text[..start].chars().next_back().is_some_and(before)
                    && !text[start + token.len()..]
                        .chars()
                        .next()
                        .is_some_and(after)
            })
        })
}

fn tarball_match(
    package: &Package,
    commands: &[String],
    cwd: &str,
    npm: &NpmCoverage,
) -> Option<bool> {
    let expression = crate::publishers::regex(r"\$\{\{[^}]+\}\}");
    let publish = crate::publishers::regex(r#"\bnpm\s+publish\s+("[^"]*"|'[^']*'|[^\s;&|]+)"#);
    let version = crate::publishers::regex(r"^(?:v?\d|\$)");
    let expected = npm_stem(&package.name);
    let dirs = npm.sources.get(&expected);
    let mut matched = None;
    for line in commands {
        let text = expression.replace_all(line, "$$VERSION");
        for target in publish.captures_iter(&text) {
            let start = target.get(0).expect("publish command").start();
            if !command_position(&text[..start]) {
                continue;
            }
            let Some(stem) = target[1]
                .trim_matches(['"', '\''])
                .rsplit('/')
                .next()
                .and_then(|file| file.strip_suffix(".tgz"))
            else {
                continue;
            };
            // npm pack flattens @scope/name to scope-name. An optional
            // version suffix must not mistake foo-extra for foo.
            if stem == expected
                || stem
                    .strip_prefix(&expected)
                    .and_then(|value| value.strip_prefix('-'))
                    .is_some_and(|suffix| version.is_match(suffix))
            {
                let file = target[1].trim_matches(['"', '\'']);
                let dir = package_directory(file).trim_start_matches("./");
                let path = if cwd == "." {
                    dir.to_owned()
                } else {
                    format!("{cwd}/{dir}")
                };
                let source = if dirs.is_some_and(|dirs| dirs.contains(&path)) {
                    &path
                } else {
                    cwd
                };
                if source == package_directory(&package.manifest)
                    || (source == "." && dirs.is_none_or(|dirs| dirs.len() <= 1))
                {
                    return Some(true);
                }
            }
            matched = Some(false);
        }
    }
    matched
}

/// Keep executable steps for this manifest, preserving the job's OIDC identity.
#[must_use]
pub fn package_workflows(workflows: &[Workflow], package: &Package) -> Vec<Workflow> {
    scoped_workflows(workflows, package, true, &NpmCoverage::default())
}

// Pack and push may live in separate jobs. A dotted sibling's name is
// not a version suffix, even if the artifact ends with a version variable.
fn has_nuget_artifact(workflow: &Workflow, package: &Package) -> bool {
    if package.registry != Registry::NuGet || package.name.is_empty() {
        return false;
    }
    let suffix = crate::publishers::regex(
        r"^[.](?:(?:\d+(?:[.]\d+){0,3}(?:[-+][\w.+-]+)?|[$][\w]+|[$][{][^}\r\n]+[}]{1,2}|[*])[.])?nupkg\b",
    );
    let contents = workflow.contents.to_ascii_lowercase();
    let id = package.name.to_ascii_lowercase();
    contents.match_indices(&id).any(|(start, _)| {
        !contents[..start]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
            && suffix.is_match(&contents[start + id.len()..])
    })
}

fn packs_project(blocks: &[Vec<String>], fallback: &str, package: &Package) -> bool {
    if package.registry != Registry::NuGet {
        return false;
    }
    let pack = crate::publishers::regex(r#"\bdotnet\s+pack\s+["']?([\w./-]+\.(?:cs|fs|vb)proj)\b"#);
    blocks.iter().any(|block| {
        let cwd = working(block);
        let base = Path::new(cwd.as_deref().unwrap_or(fallback).trim_start_matches("./"));
        executable_lines(block).iter().any(|line| {
            pack.captures(line)
                .is_some_and(|project| base.join(&project[1]) == Path::new(&package.manifest))
        })
    })
}

pub(crate) fn scoped_workflows(
    workflows: &[Workflow],
    package: &Package,
    match_directories: bool,
    npm: &NpmCoverage,
) -> Vec<Workflow> {
    let directory = package_directory(&package.manifest);
    let step = crate::publishers::regex(r"^\s*-\s+[\w-]+\s*:");
    let cd = crate::publishers::regex(r#"\bcd\s+['"]?([\w./-]+)"#);
    workflows
        .iter()
        .map(|workflow| {
            let artifact_matches = has_nuget_artifact(workflow, package);
            let parsed = parse_workflow(&workflow.contents);
            let jobs = parsed
                .jobs
                .iter()
                .filter_map(|job| {
                    let start = job
                        .lines
                        .iter()
                        .position(|line| line.trim_start().starts_with("steps:"));
                    let Some(start) = start else {
                        let called = job.lines.iter().any(|line| {
                            line.trim_start().starts_with("uses: ./.github/workflows/")
                                || line.trim_start().starts_with("uses: './.github/workflows/")
                                || line
                                    .trim_start()
                                    .starts_with("uses: \"./.github/workflows/")
                        });
                        // A reusable-workflow caller has no steps or working directory of
                        // its own; it carries the OIDC identity of whatever its callee
                        // publishes, and the callee is scoped separately.
                        return called
                            .then(|| format!("  {}:\n{}", job.name, job.lines.join("\n")));
                    };
                    let prefix = &job.lines[..=start];
                    let mut blocks: Vec<Vec<String>> = Vec::new();
                    for line in &job.lines[start + 1..] {
                        if step.is_match(line) {
                            blocks.push(Vec::new());
                        }
                        if let Some(block) = blocks.last_mut() {
                            block.push(line.clone());
                        }
                    }
                    let fallback = working(prefix)
                        .or_else(|| working(&parsed.header))
                        .unwrap_or_else(|| ".".into());
                    let project_matches = packs_project(&blocks, &fallback, package);
                    let matching: Vec<bool> = blocks
                        .iter()
                        .map(|block| {
                            let commands = executable_lines(block);
                            if commands.is_empty() {
                                return false;
                            }
                            let text = commands.join("\n");
                            let script = script_references(&commands)
                                .iter()
                                .any(|script| {
                                    directory != "." && script.starts_with(&format!("{directory}/"))
                                })
                                .then(|| directory.to_owned());
                            let cwd = working(block)
                                .or_else(|| cd.captures(&text).map(|value| value[1].to_owned()))
                                .or_else(|| {
                                    script_references(&commands)
                                        .iter()
                                        .find_map(|s| npm.roots.get(s).cloned())
                                })
                                .or(script)
                                .unwrap_or_else(|| fallback.clone());
                            let cwd = cwd.trim_start_matches("./").trim_end_matches('/');
                            let cwd = if cwd.is_empty() { "." } else { cwd };
                            if package.registry == Registry::Npm {
                                if let Some(matched) = tarball_match(package, &commands, cwd, npm) {
                                    return matched;
                                }
                                if cwd == "."
                                    && !npm.members.is_empty()
                                    && commands.iter().any(|line| npm.commands.contains(line))
                                {
                                    return npm.members.contains(directory);
                                }
                            }
                            if project_matches
                                || artifact_matches
                                || (package.registry == Registry::NuGet
                                    && directory != "."
                                    && Path::new(&package.manifest)
                                        .extension()
                                        .is_some_and(|ext| ext == "nuspec")
                                    && text.contains(&format!(
                                        "/{}-nuget",
                                        directory.split('/').next().unwrap_or_default()
                                    ))
                                    && text.contains(".nupkg"))
                            {
                                return true;
                            }
                            if package.registry == Registry::CratesIo
                                && text.contains(&format!(
                                    "--rust-root {}",
                                    directory.split('/').next().unwrap_or_default()
                                ))
                            {
                                return true;
                            }
                            if !match_directories {
                                return true;
                            }
                            if text.contains("--workspaces")
                                || text.contains("--recursive")
                                || text.contains("publish --all")
                                || text.contains(&format!("--workspace={}", package.name))
                                || text.contains(&format!("--workspace {}", package.name))
                            {
                                return true;
                            }
                            cwd == directory
                                || (ancestor(cwd, directory) && names_package(package, &text, cwd))
                        })
                        .collect();
                    // Action-only steps (authentication exchanges such as
                    // crates-io-auth-action) belong to the job that publishes this package.
                    let run = crate::publishers::regex(r"^\s*-?\s*run\s*:");
                    let kept = blocks
                        .iter()
                        .zip(&matching)
                        .filter(|(block, matched)| {
                            **matched || !block.iter().any(|line| run.is_match(line))
                        })
                        .flat_map(|(block, _)| block.iter().cloned())
                        .collect::<Vec<_>>();
                    matching.contains(&true).then(|| {
                        format!(
                            "  {}:\n{}\n{}",
                            job.name,
                            prefix.join("\n"),
                            kept.join("\n")
                        )
                    })
                })
                .collect::<Vec<_>>();
            Workflow {
                name: workflow.name.clone(),
                contents: format!("{}\njobs:\n{}", parsed.header.join("\n"), jobs.join("\n")),
            }
        })
        .collect()
}

/// Warn when a second npm manifest stops tracking the package it re-exports.
pub fn audit_wrappers(root: &std::path::Path, packages: &mut [Package]) -> anyhow::Result<()> {
    let npm = packages
        .iter()
        .filter(|p| p.registry == crate::Registry::Npm)
        .cloned()
        .collect::<Vec<_>>();
    for wrapper in packages
        .iter_mut()
        .filter(|p| p.registry == crate::Registry::Npm)
    {
        let contents = std::fs::read_to_string(root.join(&wrapper.manifest))?;
        let data: serde_json::Value =
            serde_json::from_str(contents.trim_start_matches('\u{feff}'))?;
        for target in npm
            .iter()
            .filter(|p| p.name != wrapper.name && data["dependencies"].get(&p.name).is_some())
        {
            if wrapper.version != target.version {
                wrapper.warnings.push(format!("wrapper {}@{} differs from {}@{}; update both manifests and the wrapper dependency for every release",wrapper.name,wrapper.version.as_deref().unwrap_or_default(),target.name,target.version.as_deref().unwrap_or_default()));
            }
        }
    }
    Ok(())
}
