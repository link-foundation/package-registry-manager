use super::{
    code_lines, command_position, executable_lines, job_pattern, package_script, publishing_line,
    read_inside, regex, release_evidence, script_publishes, script_references, script_wrappers,
    unquote, working_directories, Job, ParsedWorkflow, Registry, CHANGESETS_PUBLISH, RUN_SCRIPT,
};
use regex::Regex;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::LazyLock;

/// Detect publication in one job, including referenced scripts.
#[must_use]
pub fn job_publishes(root: &Path, parsed: &ParsedWorkflow, job: &Job, registry: Registry) -> bool {
    let mut executable = executable_lines(&job.lines);
    if registry == Registry::NuGet {
        executable.retain(|line| {
            !line.contains("nuget.pkg.github.com") && !line.contains("--source github")
        });
    }
    // SwiftPM consumers resolve Git tags: a tag or release that names the
    // Swift package is the publication.
    if registry == Registry::Swiftpm {
        return crate::swift_distribution::swift_release_evidence(&executable.join("\n"));
    }
    if let Some(evidence) = release_evidence(registry) {
        return evidence.is_match(&executable.join("\n"));
    }
    let Some(pattern) = job_pattern(registry) else {
        return false;
    };
    matches_commands(root, parsed, job, &executable, Some(registry), pattern)
}

pub(super) fn matches_commands(
    root: &Path,
    parsed: &ParsedWorkflow,
    job: &Job,
    executable: &[String],
    registry: Option<Registry>,
    pattern: &Regex,
) -> bool {
    // Keep the wrapper and package.json in the same step's effective cwd.
    if matches!(registry, Some(Registry::Npm) | None) {
        let step = regex(r"^\s*-\s+[\w-]+\s*:");
        let starts: Vec<_> = job
            .lines
            .iter()
            .enumerate()
            .filter_map(|(i, line)| step.is_match(line).then_some(i))
            .collect();
        if let Some(&first) = starts.first() {
            let defaults = parsed.header.iter().chain(&job.lines[..first]);
            return starts.iter().enumerate().any(|(i, &start)| {
                let lines =
                    &job.lines[start..starts.get(i + 1).copied().unwrap_or(job.lines.len())];
                let directories = working_directories(defaults.clone().chain(lines));
                let mut commands = executable_lines(lines);
                if lines.iter().any(|line| line.contains("changesets/action@")) {
                    commands.extend(
                        lines
                            .iter()
                            .filter_map(|line| CHANGESETS_PUBLISH.captures(line))
                            .map(|captures| unquote(&captures[1]).to_owned()),
                    );
                }
                commands_publish(
                    root,
                    &directories[directories.len() - 1..],
                    &commands,
                    registry,
                    pattern,
                )
            });
        }
    }
    let directories = working_directories(parsed.header.iter().chain(&job.lines));
    commands_publish(root, &directories, executable, registry, pattern)
}

pub fn workspace_publisher(root: &Path, line: &str) -> bool {
    static WORKSPACE: LazyLock<Regex> = LazyLock::new(|| {
        regex(
            r"\bchangeset\s+publish\b|\bnpm\s+publish\s+[^;&|]*--workspaces\b|\bpnpm\s+(?:-r|--recursive)\s+publish\b",
        )
    });
    commands_publish(root, &[String::new()], &[line.to_owned()], None, &WORKSPACE)
}

static SPAWNED_SCRIPT: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"(?m)^[ \t]*(?:(?:const|let|var)\s+\w+\s*=\s*|return\s+)?(?:spawn|execFile)(?:Sync)?\s*\(\s*["']npm["']\s*,\s*\[\s*["']run(?:-script)?["']\s*,\s*["']([\w:.-]+)["']\s*,?\s*\]\s*(?:\)|,\s*\{[^{}]*\})"#,
    )
});

fn commands_publish(
    root: &Path,
    directories: &[String],
    executable: &[String],
    registry: Option<Registry>,
    pattern: &Regex,
) -> bool {
    if publishing_line(executable, pattern) {
        return true;
    }
    let mut scripts = Vec::new();
    let mut followed = BTreeMap::new();
    let mut follows_publisher = |commands: &[String], script_lines: &mut Vec<String>| {
        for line in commands {
            for script in script_references(std::slice::from_ref(line)) {
                let Some(contents) = followed.entry(script.clone()).or_insert_with(|| {
                    if line
                        .split_once(&script)
                        .is_some_and(|(prefix, _)| prefix.ends_with('/') && prefix.contains('$'))
                    {
                        read_inside(root, &[String::new()], &script)
                    } else {
                        read_inside(root, directories, &script)
                    }
                }) else {
                    continue;
                };
                if line.contains("--dry-run")
                    || script_wrappers::checks_script(line, &script, contents, registry)
                {
                    continue;
                }
                let lines = code_lines(contents, &script);
                let publishes = registry.map_or_else(
                    || publishing_line(&lines, pattern),
                    |registry| script_publishes(&lines, registry, &script),
                );
                if publishes {
                    return true;
                }
                if matches!(registry, None | Some(Registry::Npm))
                    && matches!(
                        script.rsplit('.').next(),
                        Some("js" | "mjs" | "cjs" | "ts" | "mts" | "cts")
                    )
                {
                    let source = lines.join("\n");
                    if let Some(cwd) = script_directory(&source)
                        .filter(|_| !line.trim_start().starts_with("echo "))
                    {
                        if let Some(manifest) = read_inside(root, &[cwd], "package.json") {
                            for call in regex(r"&&\s*npm run\s+([\w:.-]+)").captures_iter(&source) {
                                if package_script(&manifest, &call[1])
                                    .is_some_and(|command| publishing_line(&[command], pattern))
                                {
                                    return true;
                                }
                            }
                        }
                    }
                    for call in SPAWNED_SCRIPT.captures_iter(&lines.join("\n")) {
                        if !call[0].contains("cwd") {
                            script_lines.push(format!("npm run {}", &call[1]));
                        }
                    }
                }
                script_lines.extend(lines);
            }
        }
        false
    };
    if follows_publisher(executable, &mut scripts) {
        return true;
    }
    // A package script may run from the job, its changesets command, or a
    // script, as in `$`npm run changeset:publish``.
    let mut visited = std::collections::BTreeSet::new();
    scripts.extend_from_slice(executable);
    while let Some(line) = scripts.pop() {
        if line.contains("--dry-run") {
            continue;
        }
        for captures in RUN_SCRIPT.captures_iter(&line) {
            if !command_position(&line[..captures.get(0).expect("match").start()]) {
                continue;
            }
            let name = captures
                .get(1)
                .or_else(|| captures.get(2))
                .map_or("", |name| name.as_str());
            if !visited.insert(name.to_owned()) {
                continue;
            }
            let command = read_inside(root, directories, "package.json")
                .and_then(|manifest| package_script(&manifest, name));
            if let Some(command) = command {
                scripts.push(command.clone());
                let command = [command];
                if publishing_line(&command, pattern)
                    || follows_publisher(&command, &mut Vec::new())
                {
                    return true;
                }
            }
        }
    }
    false
}

pub(crate) fn script_directory(source: &str) -> Option<String> {
    let cd = regex(r"\b(?:shell|\$)`cd\s+([^\s]+)\s*&&\s*npm run\b").captures(source)?;
    match &cd[1] {
        "${packageRoot}" | "${jsRoot}" if source.contains("getJsRoot(") => Some("js".into()),
        path if regex(r"^[\w./-]+$").is_match(path) => Some(path.to_owned()),
        _ => None,
    }
}
