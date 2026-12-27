import { parse } from "yaml";
import path from "node:path";
import { readInside, scriptReferences } from "./publishers.mjs";
import { swiftReleaseEvidence } from "./swift-distribution.mjs";

/**
 * Registries without an upload command: a release is a tag, a GitHub release
 * asset or a registry update hook. The evidence is matched anywhere in the
 * job's executable lines, as the URL is usually an argument.
 */
export const RELEASE_EVIDENCE = new Map([
  ["packagist", /packagist\.org\/api\/(?:update|create)-package/],
  [
    "go-modules",
    /\bgh\s+release\s+create\b|\bgit\s+push\b[^\n]*\btags?\b|proxy\.golang\.org/,
  ],
  ["cmake", /\bgh\s+release\s+(?:create|upload)\b/],
  // SwiftPM consumers resolve Git tags: a tag or release that names the
  // Swift package is the publication.
  ["swiftpm", { test: swiftReleaseEvidence }],
]);

// Resolve before filtering jobs, which can drop the job defining an anchor.
// Keep run blocks intact for the command scanner and never rewrite the source.
export function permissionAliases(contents) {
  if (!/permissions:\s*[&*]/.test(contents)) {
    return contents;
  }
  try {
    const doc = parse(contents, { maxAliasCount: 50, merge: true });
    let job;
    return contents
      .split("\n")
      .map((line) => {
        const key = /^\s+(['"]?)([\w-]+)\1:\s*$/.exec(line);
        if (key && Object.hasOwn(doc.jobs ?? {}, key[2])) {
          job = key[2];
        }
        // Preserve block anchors as ordinary mappings after resolving aliases.
        if (/^\s*permissions:\s*&/.test(line)) {
          return line.replace(/&[\w-]+\s*/, "");
        }
        const match = /^(\s*)permissions:\s*\*/.exec(line);
        if (!match) {
          return line;
        }
        const grant = (match[1] ? doc.jobs?.[job] : doc)?.permissions;
        if (!grant) {
          return line;
        }
        return `${match[1]}permissions: ${
          grant === "write-all" || grant["id-token"] === "write"
            ? "{id-token: write}"
            : "{}"
        }`;
      })
      .join("\n");
  } catch {
    return contents;
  }
}

// Follow only local composite actions. Keep the original inputs next to the
// steps so package names and token expressions remain visible to discovery.
async function expand(
  root,
  contents,
  seen = new Set(),
  budget = { remaining: 64 },
) {
  const lines = contents.split("\n"),
    result = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    result.push(line);
    const match = /^(\s*)(-\s+)?uses:\s*['"]?[.$]\/([\w./-]+)(?:['"\s]|$)/.exec(
      line,
    );
    if (
      !match ||
      match[3].startsWith(".github/workflows/") ||
      seen.has(match[3]) ||
      seen.size >= 8 ||
      budget.remaining-- <= 0
    ) {
      continue;
    }
    const source =
      (await readInside(root, [""], `${match[3]}/action.yml`)) ??
      (await readInside(root, [""], `${match[3]}/action.yaml`));
    if (!source || !/^\s*using:\s*['"]?composite\b/m.test(source)) {
      continue;
    }
    const steps = /^ +steps:\s*\n([\s\S]+)/m.exec(source)?.[1];
    if (!steps) {
      continue;
    }
    const indent = match[1].length - (match[2] ? 0 : 2);
    while (
      i + 1 < lines.length &&
      (!lines[i + 1].trim() || lines[i + 1].search(/\S/) > indent)
    ) {
      result.push(lines[++i]);
    }
    const nested = await expand(
      root,
      steps,
      new Set([...seen, match[3]]),
      budget,
    );
    const pad = nested.search(/\S/);
    for (const step of nested.split("\n")) {
      if (step.trim()) {
        result.push(" ".repeat(Math.max(0, indent)) + step.slice(pad));
      }
    }
  }
  return result.join("\n");
}

export async function workflowEvidence(root, workflows) {
  return Promise.all(
    workflows.map(async (workflow) => ({
      ...workflow,
      contents: await expand(root, permissionAliases(workflow.contents)),
    })),
  );
}

// Swift release scripts may export a nested source tree to a different Git
// repository. Require both the literal path and a corresponding destination.
export async function swiftWorkflows(root, workflows, item) {
  const directory = path.posix.dirname(item.manifest);
  return Promise.all(
    workflows.map(async (workflow) => {
      const { contents } = workflow;
      const swiftScripts = [];
      for (const script of scriptReferences(contents.split("\n")).filter((s) =>
        /swift.*\.py$/i.test(s),
      )) {
        if (!contents.includes(`${script} publish`)) {
          continue;
        }
        const source = await readInside(root, [""], script);
        if (
          !source ||
          !/(?:refs\/tags\/|["']tag["'])/.test(source) ||
          !/(?:["']push["']|["']release["'])/.test(source)
        ) {
          continue;
        }
        const literals = new Map(
          [...source.matchAll(/^([A-Z_]+)\s*=\s*["']([\w./-]+)["']/gm)].map(
            ([, k, v]) => [k, v],
          ),
        );
        const prefix = [...literals]
          .find(([k, v]) => k.endsWith("_PATH") && v === directory)?.[0]
          .slice(0, -5);
        if (directory !== "." && !prefix) {
          continue;
        }
        const target = literals.get(`${prefix}_REPOSITORY`);
        if (target && /^[\w.-]+\/[\w.-]+$/.test(target)) {
          item.distribution_repository = target;
        } else if (directory !== ".") {
          continue;
        }
        swiftScripts.push(script);
      }
      return { ...workflow, swiftScripts };
    }),
  );
}
