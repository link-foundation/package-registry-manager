import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  executableLines,
  workspacePublisher,
  readInside,
  parseWorkflow,
  scriptReferences,
  scriptDirectory,
} from "./publishers.mjs";
import { globExpression } from "./skips.mjs";
import { commandPosition } from "./source-code.mjs";

/** Resolve repository-wide publishers once, before filtering individual manifests. */
export async function npmCoverage(root, workflows, packages) {
  const members = new Set();
  const sources = new Map();
  const commands = new Set();
  let workspaces;
  try {
    const manifest = await readInside(root, [""], "package.json");
    workspaces = JSON.parse(
      manifest?.replace(/^\uFEFF/, "") ?? "{}",
    ).workspaces;
  } catch {
    // Discovery reports malformed manifests separately.
  }
  const patterns = workspaces?.packages ?? workspaces;
  const globs = Array.isArray(patterns)
    ? patterns
        .filter((pattern) => typeof pattern === "string")
        .map((pattern) => ({
          exclude: pattern.startsWith("!"),
          match: globExpression(pattern.replace(/^!/, "")),
        }))
    : [];
  for (const pkg of packages) {
    if (pkg?.registry !== "npm" || !pkg.publishable) {
      continue;
    }
    const dir = path.posix.dirname(pkg.manifest);
    const key = npmStem(pkg.name);
    const dirs = sources.get(key) ?? new Set();
    dirs.add(dir);
    sources.set(key, dirs);
    if (globs.findLast(({ match }) => match.test(dir))?.exclude === false) {
      members.add(dir);
    }
  }
  if (members.size) {
    const lines = workflows.flatMap(({ contents }) =>
      parseWorkflow(contents).jobs.flatMap((job) => executableLines(job.lines)),
    );
    for (const line of new Set(lines)) {
      if (await workspacePublisher(root, line)) {
        commands.add(line);
      }
    }
  }
  const roots = new Map();
  for (const file of workflows) {
    for (const script of scriptReferences(
      parseWorkflow(file.contents).jobs.flatMap((j) =>
        executableLines(j.lines),
      ),
    )) {
      if (!roots.has(script)) {
        roots.set(
          script,
          scriptDirectory((await readInside(root, [""], script)) ?? ""),
        );
      }
    }
  }
  return { members, commands, sources, roots };
}

function npmStem(name) {
  return name.replace(/^@/, "").replace("/", "-");
}

function npmTarballTargets(commands) {
  const targets = [];
  for (const line of commands) {
    const text = line.replace(/\$\{\{[^}]+\}\}/g, "$VERSION");
    for (const match of text.matchAll(
      /\bnpm\s+publish\s+("[^"]*"|'[^']*'|[^\s;&|]+)/g,
    )) {
      const file = match[1].replace(/^['"]|['"]$/g, "");
      if (
        file.endsWith(".tgz") &&
        commandPosition(text.slice(0, match.index))
      ) {
        targets.push(file);
      }
    }
  }
  return targets;
}

function matchesNpmTarball(name, file, cwd, directory, sources) {
  const stem = path.posix.basename(file, ".tgz");
  // npm pack flattens @scope/name to scope-name. Require a version-like
  // suffix so e.g. foo-extra-1.0.0.tgz does not cover foo.
  const expected = npmStem(name);
  // A concrete path or package cwd outranks the basename. A staged
  // artifact at the root needs an unambiguous source.
  const dirs = sources?.get(expected);
  const target = path.posix.dirname(path.posix.join(cwd, file));
  const source = dirs?.has(target) && target !== "." ? target : cwd;
  if (source !== "." || dirs?.size > 1) {
    if (source !== directory) {
      return false;
    }
  }
  return (
    stem === expected ||
    (stem.startsWith(`${expected}-`) &&
      /^(?:v?\d|\$)/.test(stem.slice(expected.length + 1)))
  );
}

/** Keep executable steps for this manifest, preserving the job's OIDC identity. */
export function packageWorkflows(
  workflows,
  packageInfo,
  matchDirectories = true,
  npm,
) {
  const directory = path.posix.dirname(packageInfo.manifest);
  const working = (lines) =>
    lines
      .map(
        (line) =>
          /^\s*(?:-\s+)?working-directory\s*:\s*['"]?([\w./-]+)/.exec(
            line,
          )?.[1],
      )
      .filter(Boolean)
      .at(-1);
  // A step running in a parent directory publishes this package only when
  // it names it, as in `cargo publish -p name` or a shell function invoked
  // with the name, or reads its manifest by path.
  const ancestor = (cwd, child) =>
    child !== cwd && (cwd === "." || child.startsWith(`${cwd}/`));
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const namesPackage = (text, cwd) => {
    const end = packageInfo.registry === "nuget" ? "(?![\\w.-])" : "(?![\\w-])";
    const relative =
      cwd === "."
        ? packageInfo.manifest
        : packageInfo.manifest.slice(cwd.length + 1);
    return [packageInfo.name, relative]
      .filter(Boolean)
      .some((token) =>
        new RegExp(`(?<![\\w./-])${escape(token)}${end}`).test(text),
      );
  };
  return workflows.map((workflow) => {
    // Pack and push may live in separate jobs. Only a version, variable
    // or wildcard can follow the ID, never a dotted sibling's name.
    const nuget = packageInfo.registry === "nuget";
    const packaged =
      nuget &&
      new RegExp(
        `(?:^|[^\\w.-])${escape(packageInfo.name)}[.](?:(?:\\d+(?:[.]\\d+){0,3}(?:[-+][\\w.+-]+)?|[$][\\w]+|[$][{][^}\\r\\n]+[}]{1,2}|[*])[.])?nupkg\\b`,
        "i",
      ).test(workflow.contents);
    const parsed = parseWorkflow(workflow.contents);
    const jobs = parsed.jobs.flatMap((job) => {
      const start = job.lines.findIndex((line) => /^\s*steps\s*:/.test(line));
      if (start < 0) {
        const called = job.lines.some((line) =>
          /^\s*uses\s*:\s*["']?\.\/\.github\/workflows\//.test(line),
        );
        // A reusable-workflow caller has no steps or working directory of its
        // own; it carries the OIDC identity of whatever its callee publishes,
        // and the callee is scoped separately.
        return called ? [`  ${job.name}:\n${job.lines.join("\n")}`] : [];
      }
      const prefix = job.lines.slice(0, start + 1);
      const blocks = [];
      for (const line of job.lines.slice(start + 1)) {
        if (/^\s*-\s+[\w-]+\s*:/.test(line)) {
          blocks.push([]);
        }
        if (blocks.length) {
          blocks.at(-1).push(line);
        }
      }
      const fallback = working(prefix) ?? working(parsed.header) ?? ".";
      const packed =
        nuget &&
        blocks.some((block) =>
          executableLines(block).some((line) => {
            const project =
              /\bdotnet\s+pack\s+["']?([\w./-]+\.(?:cs|fs|vb)proj)\b/.exec(
                line,
              )?.[1];
            return (
              project &&
              path.posix.join(working(block) ?? fallback, project) ===
                packageInfo.manifest
            );
          }),
        );
      const matching = blocks.filter((block) => {
        const commands = executableLines(block);
        if (!commands.length) {
          return false;
        }
        const text = commands.join("\n");
        const cd = /\bcd\s+['"]?([\w./-]+)/.exec(text)?.[1];
        const scripts = scriptReferences(commands);
        const inferred = scripts.find(
          (script) => directory !== "." && script.startsWith(`${directory}/`),
        )
          ? directory
          : undefined;
        const cwd =
          (
            working(block) ??
            cd ??
            scripts.map((s) => npm?.roots?.get(s)).find(Boolean) ??
            inferred ??
            fallback
          )
            .replace(/^\.\//, "")
            .replace(/\/$/, "") || ".";
        if (packageInfo.registry === "npm") {
          const targets = npmTarballTargets(commands);
          if (targets.length > 0) {
            return targets.some((file) =>
              matchesNpmTarball(
                packageInfo.name,
                file,
                cwd,
                directory,
                npm?.sources,
              ),
            );
          }
          if (
            cwd === "." &&
            npm?.members.size &&
            commands.some((line) => npm.commands.has(line))
          ) {
            return npm.members.has(directory);
          }
        }
        if (
          workflow.swiftScripts?.some((script) =>
            text.includes(`${script} publish`),
          )
        ) {
          return true;
        }
        // A native build may hand off an artifact directory such as cpp-nuget.
        if (
          nuget &&
          directory !== "." &&
          packageInfo.manifest.endsWith(".nuspec") &&
          text.includes(`/${directory.split("/")[0]}-nuget`) &&
          text.includes(".nupkg")
        ) {
          return true;
        }
        if (nuget && (packaged || packed)) {
          return true;
        }
        if (
          packageInfo.registry === "crates-io" &&
          text.includes(`--rust-root ${directory.split("/")[0]}`)
        ) {
          return true;
        }
        if (!matchDirectories) {
          return true;
        }
        if (/--workspaces|--recursive|\bpublish\s+--all\b/.test(text)) {
          return true;
        }
        if (
          text.includes(`--workspace=${packageInfo.name}`) ||
          text.includes(`--workspace ${packageInfo.name}`)
        ) {
          return true;
        }
        return (
          cwd === directory ||
          (ancestor(cwd, directory) && namesPackage(text, cwd))
        );
      });
      // Action-only steps (authentication exchanges such as
      // crates-io-auth-action) belong to the job that publishes this package.
      const kept = blocks.filter(
        (block) =>
          matching.includes(block) ||
          !block.some((line) => /^\s*-?\s*run\s*:/.test(line)),
      );
      return matching.length
        ? [`  ${job.name}:\n${prefix.join("\n")}\n${kept.flat().join("\n")}`]
        : [];
    });
    return {
      ...workflow,
      contents: `${parsed.header.join("\n")}\njobs:\n${jobs.join("\n")}`,
    };
  });
}

/** Warn when a second npm manifest re-exports a sibling but stops tracking it. */
export async function auditWrappers(root, packages) {
  const npm = packages.filter((item) => item.registry === "npm");
  for (const wrapper of npm) {
    const data = JSON.parse(
      (await readFile(path.join(root, wrapper.manifest), "utf8")).replace(
        /^\uFEFF/,
        "",
      ),
    );
    for (const target of npm.filter(
      (target) => target !== wrapper && data.dependencies?.[target.name],
    )) {
      if (wrapper.version !== target.version) {
        wrapper.warnings = [
          ...(wrapper.warnings ?? []),
          `wrapper ${wrapper.name}@${wrapper.version} differs from ${target.name}@${target.version}; update both manifests and the wrapper dependency for every release`,
        ];
      }
    }
  }
}
