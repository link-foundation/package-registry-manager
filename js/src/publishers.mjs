import { permissionAliases } from "./workflow-evidence.mjs";
import { swiftReleaseEvidence } from "./swift-distribution.mjs";
import { authenticationFacts, publishingPolicy } from "./publishing-state.mjs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { stripComments, commandPosition } from "./source-code.mjs";
import { publishesWithWrapper } from "./publishing-scripts.mjs";

/** Registries whose trusted publisher is bound to a workflow file. */
export const TRUSTED_REGISTRIES = Object.freeze([
  "npm",
  "crates-io",
  "pypi",
  "rubygems",
  "nuget",
  "jsr",
]);

export const JOB_PATTERNS = new Map([
  ["rubygems", /\bgem\s+push\b|rubygems\/release-gem/],
  ["nuget", /\bdotnet\s+nuget\s+push\b|PRM_NUGET_OIDC|\bnuget\s+push\b/i],
  ["jsr", /\bdeno\s+publish\b|\bjsr\s+publish\b/],
  ["docker-hub", /docker\/login-action|\bdocker\s+(?:login|push)\b/],
  [
    "maven-central",
    /(?:\.\/|\b)mvnw?\s+(?:-\S+\s+)*deploy\b|(?:\.\/|\b)(?:gradlew?|(?:bash\s+)?[\w./-]*gradle[\w-]*\.sh)\s+(?:-\S+\s+)*publish(?:ToMavenCentral|AndReleaseToMavenCentral|AllPublicationsTo\w+|ToSonatype)?\b/,
  ],
  ["vscode-marketplace", /\bvsce\s+publish\b/],
  ["open-vsx", /\bovsx\s+publish\b/],
  [
    "chrome-web-store",
    /chrome-webstore-upload|chrome-web-store|chromewebstore/,
  ],
  [
    "npm",
    /\b(?:npm|pnpm)\s+(?:-r\s+|--recursive\s+)?(?:stage\s+)?publish\b|\byarn\s+npm\s+publish\b|\bchangeset\s+publish\b|changesets\/action\/publish@|JS-DevTools\/npm-publish/,
  ],
  [
    "crates-io",
    /\bcargo\s+(?:\+\S+\s+)?(?:workspaces\s+|ws\s+)?publish\b|katyo\/publish-crates/,
  ],
  [
    "pypi",
    /pypa\/gh-action-pypi-publish|\b(?:python(?:3(?:\.\d+)?)?\s+-m\s+)?twine\s+upload\b|\b(?:uv|poetry|hatch|flit|pdm)\s+publish\b/,
  ],
]);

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

// Scripts usually pass the subcommand as a separate argument, as in
// `spawnSync("npm", ["publish"])` or `Command::new("cargo")` followed by
// `.arg("publish")` within the next few lines.
const SCRIPT_WINDOW = 12;
const SCRIPT_PATTERNS = new Map([
  ["rubygems", [/\bgem\b/, /["'`]push["'`]/]],
  ["nuget", [/\b(?:dotnet|nuget)\b/, /["'`]push["'`]/]],
  ["jsr", [/\b(?:deno|jsr)\b/, /["'`]publish["'`]/]],
  [
    "maven-central",
    [/\b(?:mvnw?|gradlew?)\b/, /["'`](?:deploy|publish\w*)["'`]/],
  ],
  ["vscode-marketplace", [/\bvsce\b/, /["'`]publish["'`]/]],
  ["open-vsx", [/\bovsx\b/, /["'`]publish["'`]/]],
  ["npm", [/\b(?:npm|pnpm|yarn)\b/, /["'`]publish["'`]/]],
  ["crates-io", [/\bcargo\b/, /["'`]publish["'`]/]],
  [
    "pypi",
    [/\b(?:twine|uv|poetry|hatch|flit|pdm)\b/, /["'`](?:upload|publish)["'`]/],
  ],
]);

const TOKEN_SECRETS = new Map([
  ["rubygems", ["GEM_HOST_API_KEY", "RUBYGEMS_API_KEY"]],
  ["nuget", ["NUGET_API_KEY", "NUGET_TOKEN"]],
  ["jsr", ["JSR_TOKEN"]],
  ["docker-hub", ["DOCKERHUB_TOKEN", "DOCKER_HUB_TOKEN", "DOCKER_PASSWORD"]],
  [
    "maven-central",
    [
      "MAVEN_CENTRAL_TOKEN",
      "MAVEN_CENTRAL_PASSWORD",
      "OSSRH_TOKEN",
      "OSSRH_PASSWORD",
      "SONATYPE_TOKEN",
      "CENTRAL_TOKEN",
    ],
  ],
  ["vscode-marketplace", ["VSCE_PAT", "VSCE_TOKEN"]],
  ["open-vsx", ["OVSX_PAT", "OVSX_TOKEN"]],
  [
    "chrome-web-store",
    ["CHROME_WEB_STORE_REFRESH_TOKEN", "CHROME_REFRESH_TOKEN"],
  ],
  ["npm", ["NPM_TOKEN", "NPM_AUTH_TOKEN"]],
  [
    "crates-io",
    ["CARGO_TOKEN", "CARGO_REGISTRY_TOKEN", "CRATES_IO_TOKEN", "CRATES_TOKEN"],
  ],
  ["pypi", ["PYPI_TOKEN", "PYPI_API_TOKEN", "PYPI_PASSWORD", "TWINE_PASSWORD"]],
]);

const TRUSTED_PUBLISHING_HINTS = new Map([
  ["npm", "npm trusted publishing (`id-token: write` and npm 11.5.1 or newer)"],
  [
    "crates-io",
    "crates.io trusted publishing (`rust-lang/crates-io-auth-action` with `id-token: write`)",
  ],
  [
    "pypi",
    "PyPI trusted publishing (`pypa/gh-action-pypi-publish` with `id-token: write`)",
  ],
]);

const SCRIPT_REFERENCE =
  /^(?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:mjs|cjs|js|mts|cts|ts|rs|sh|bash|py)$/;
const RUN_SCRIPT =
  /\bnpm\s+run(?:-script)?\s+([\w:.-]+)|\b(?:pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g;
// `changesets/action` runs its `publish` (v1) or `publish-script` (v2) input.
const CHANGESETS_PUBLISH = /^\s*publish(?:-script)?\s*:\s*(.+?)\s*$/;
const LOCAL_WORKFLOW =
  /^\s*uses\s*:\s*["']?\.\/\.github\/workflows\/([\w.-]+\.ya?ml)/;
const MAX_SCRIPT_BYTES = 1024 * 1024;

/**
 * Split workflow jobs by indentation, retaining source positions.
 */
export function parseWorkflow(contents) {
  const lines = stripComments(permissionAliases(contents)).split(/\r?\n/);
  const start = lines.findIndex((line) => /^jobs\s*:\s*$/.test(line));
  if (start === -1) {
    return { header: lines, jobs: [] };
  }
  let end = lines.findIndex((line, index) => index > start && /^\S/.test(line));
  end = end === -1 ? lines.length : end;
  const body = lines.slice(start + 1, end);
  const jobIndent = indentOf(body.find((line) => line.trim()) ?? "");
  const jobs = [];
  for (const line of body) {
    const header =
      line.trim() && indentOf(line) === jobIndent
        ? /^\s*["']?([\w-]+)["']?\s*:\s*$/.exec(line)
        : null;
    if (header) {
      jobs.push({ name: header[1], lines: [] });
    } else if (jobs.length > 0) {
      jobs.at(-1).lines.push(line);
    }
  }
  return {
    header: [...lines.slice(0, start), ...lines.slice(end)],
    jobs,
  };
}

/**
 * Finds the workflow jobs that publish to a registry with an OIDC token, so
 * the trusted publisher names the workflow CI actually publishes from.
 */
export async function detectPublisher(root, workflows, registry) {
  const result = await detectPublisherDetails(root, workflows, registry);
  if (result.candidates.length > 1) {
    result.details = {};
    for (const name of result.candidates) {
      const selected = workflows.filter(
        (w) => w.name === name || onlyCalled(parseWorkflow(w.contents).header),
      );
      const entry = await detectPublisher(root, selected, registry);
      result.details[name] = {
        workflow_jobs: entry.jobs,
        workflow_job_names: entry.jobNames,
        workflow_callees: entry.callees,
        environment: entry.environment,
        publishing_policy: entry.policy,
        authentication_gate: entry.gate,
        publish_operation: entry.operation,
      };
    }
  }
  if (
    ["crates-io", "npm", "pypi", "nuget"].includes(registry) &&
    (result.workflow || result.candidates.length)
  ) {
    const { policy, gates, operations } = await publishingPolicies(
      root,
      workflows,
      registry,
      result.workflow,
    );
    result.policy = policy;
    if (operations.size) {
      result.operation = operations.size === 1 ? "stage" : "direct-and-stage";
    }
    if (gates.length) {
      result.gate = gates[0].gate;
      if (gates.some((facts) => facts.passwordAlwaysToken)) {
        result.warnings.push(
          `the publish password expression \`vars.${result.gate.variable} == 'true' && '' || secrets.*\` always selects the token ('' is falsy in GitHub expressions); the variable cannot switch to OIDC`,
        );
      }
    }
    if (result.policy === "variable-gated-oidc-with-token-fallback") {
      result.warnings.push(
        `publishing selects OIDC only when the repository variable ${result.gate?.variable ?? "gate"} is 'true' and otherwise uses the token; register the trusted publisher, verify it, then set the variable`,
      );
    } else if (
      ["token-only", "authentication-unverified"].includes(result.policy)
    ) {
      result.warnings.push(
        `publishing authentication is ${result.policy}; configure OIDC publishing`,
      );
    }
  }
  if (result.workflow) {
    const selected = parseWorkflow(
      workflows.find((w) => w.name === result.workflow).contents,
    ).jobs.filter((j) => result.jobs.includes(j.name));
    const names = selected
      .map((j) => childBlock(j.lines, childIndent(j.lines), "name")?.inline)
      .filter(Boolean)
      .map(unquote);
    if (names.length) {
      result.jobNames = names;
    }
    if (
      registry === "maven-central" &&
      selected.some((j) =>
        /\bpublishToMavenCentral\b/.test(executableLines(j.lines).join(" ")),
      )
    ) {
      result.operation = "stage";
    }
  }
  return result;
}

async function publishingPolicies(root, workflows, registry, selected) {
  const parsed = new Map(
    workflows.map((workflow) => [
      workflow.name,
      {
        ...parseWorkflow(workflow.contents),
        swiftScripts: workflow.swiftScripts,
      },
    ]),
  );
  const policies = [];
  const operations = new Set();
  const gates = [];
  const visit = async (name, callerGrant, seen = new Set()) => {
    if (seen.has(name) || !parsed.has(name)) {
      return;
    }
    const workflow = parsed.get(name);
    const workflowGrant = grantsIdToken(
      childBlock(workflow.header, 0, "permissions"),
    );
    for (const job of workflow.jobs) {
      const own =
        grantsIdToken(
          childBlock(job.lines, childIndent(job.lines), "permissions"),
        ) ?? workflowGrant;
      const grant =
        callerGrant === undefined
          ? (own ?? false)
          : callerGrant && (own ?? true);
      const called = LOCAL_WORKFLOW.exec(
        job.lines.find((line) => LOCAL_WORKFLOW.test(line)) ?? "",
      )?.[1];
      if (called) {
        await visit(called, grant, new Set([...seen, name]));
      } else if (await jobPublishes(root, workflow, job, registry)) {
        const text = [...workflow.header, ...job.lines].join("\n");
        // Discovery has already resolved the publish job, including arbitrary
        // script names. Only count a token on a step that actually publishes.
        let native;
        if (registry === "npm" && grant) {
          native = false;
          const defaults = job.lines.slice(
            0,
            job.lines.findIndex((line) => /^\s*steps:/.test(line)),
          );
          for (const step of text.split(/(?=^[ \t]*- )/m)) {
            if (
              /NODE_AUTH_TOKEN\s*:\s*\$\{\{\s*secrets\./.test(step) &&
              (await jobPublishes(
                root,
                workflow,
                { lines: [...defaults, ...step.split("\n")] },
                registry,
              ))
            ) {
              native = true;
              break;
            }
          }
        }
        if (registry === "npm") {
          if (await jobPublishes(root, workflow, job, registry, NPM_STAGE)) {
            operations.add("stage");
          }
          if (await jobPublishes(root, workflow, job, registry, NPM_DIRECT)) {
            operations.add("direct");
          }
        }
        const facts = authenticationFacts(text, registry);
        if (facts.gate) {
          gates.push(facts);
        }
        policies.push(publishingPolicy([text], registry, grant, native));
      }
    }
  };
  for (const workflow of workflows) {
    if (
      (!selected || workflow.name === selected) &&
      !onlyCalled(parsed.get(workflow.name).header)
    ) {
      await visit(workflow.name);
    }
  }
  const unique = [...new Set(policies)];
  const policy =
    unique.length === 1
      ? unique[0]
      : unique.length
        ? "mixed-authentication"
        : "authentication-unverified";
  if (!operations.has("stage")) {
    operations.clear();
  }
  return { policy, gates, operations };
}

async function detectPublisherDetails(root, workflows, registry) {
  const parsedWorkflows = new Map(
    workflows.map((workflow) => [
      workflow.name,
      {
        ...parseWorkflow(workflow.contents),
        swiftScripts: workflow.swiftScripts,
      },
    ]),
  );
  const found = [];
  for (const workflow of workflows) {
    const parsed = parsedWorkflows.get(workflow.name);
    // Keep CI discovery on the caller; NuGet resolves its OIDC callee separately.
    if (onlyCalled(parsed.header)) {
      continue;
    }
    const workflowGrant = grantsIdToken(
      childBlock(parsed.header, 0, "permissions"),
    );
    for (const job of parsed.jobs) {
      const called = LOCAL_WORKFLOW.exec(
        job.lines.find((line) => LOCAL_WORKFLOW.test(line)) ?? "",
      )?.[1];
      const callee = called ? parsedWorkflows.get(called) : null;
      const chain = [];
      const environments = callee
        ? await calledEnvironments(
            root,
            parsedWorkflows,
            called,
            registry,
            new Set([workflow.name]),
            chain,
          )
        : (await jobPublishes(root, parsed, job, registry))
          ? [
              environmentName(
                childBlock(job.lines, childIndent(job.lines), "environment"),
              ),
            ]
          : [];
      if (!callee && registry === "nuget" && environments.length) {
        chain.push(`${workflow.name} -> ${job.name}`);
      }
      if (!environments.length) {
        continue;
      }
      const indent = childIndent(job.lines);
      for (const environment of environments) {
        found.push({
          workflow: workflow.name,
          job: job.name,
          callees: chain,
          idToken:
            grantsIdToken(childBlock(job.lines, indent, "permissions")) ??
            workflowGrant ??
            false,
          environment,
        });
      }
    }
  }
  const trusted = found.filter(
    (item) => !TRUSTED_REGISTRIES.includes(registry) || item.idToken,
  );
  const files = [...new Set(trusted.map((item) => item.workflow))];
  if (files.length > 1) {
    return {
      workflow: null,
      jobs: [],
      environment: null,
      candidates: files,
      warnings: [
        `several workflows publish to ${registry} with id-token: write (${files.join(", ")}); pass --workflow <file> to choose the trusted publisher`,
      ],
    };
  }
  if (files.length === 1) {
    return described(files[0], trusted);
  }
  const untrusted = [...new Set(found.map((item) => item.workflow))];
  if (untrusted.length === 1) {
    const result = described(untrusted[0], found);
    result.warnings.unshift(
      `${untrusted[0]} publishes to ${registry} from ${jobList(found)} without \`id-token: write\`; add it so trusted publishing can mint a token`,
    );
    return result;
  }
  return {
    workflow: null,
    jobs: [],
    environment: null,
    candidates: untrusted,
    warnings:
      untrusted.length > 1
        ? [
            `several workflows publish to ${registry} (${untrusted.join(", ")}) and none grants id-token: write; pass --workflow <file> to choose the trusted publisher`,
          ]
        : [],
  };
}

function described(workflow, found) {
  const jobs = found.filter((item) => item.workflow === workflow);
  const environments = [...new Set(jobs.map((item) => item.environment))];
  const warnings = [];
  if (environments.length > 1) {
    warnings.push(
      `the publishing jobs in ${workflow} use different environments (${environments.map((item) => item ?? "none").join(", ")}); pass --environment <name> to choose one`,
    );
  }
  const callees = [...new Set(jobs.flatMap((item) => item.callees ?? []))];
  return {
    workflow,
    ...(callees.length ? { callees } : {}),
    jobs: [...new Set(jobs.map((item) => item.job))],
    environment: environments.length === 1 ? environments[0] : null,
    candidates: [],
    warnings,
  };
}

function jobList(found) {
  return [...new Set(found.map((item) => item.job))]
    .map((job) => `job ${job}`)
    .join(", ");
}

/**
 * Lists the long-lived registry token secrets that workflows read, which
 * trusted publishing makes unnecessary.
 */
export function tokenSecrets(workflows, registry) {
  const names = TOKEN_SECRETS.get(registry) ?? [];
  const found = [];
  for (const workflow of workflows) {
    const lines = stripComments(workflow.contents)
      .split(/\r?\n/)
      .filter((line) => !/^\s*#/.test(line));
    for (const name of names) {
      if (
        lines.some((line) => new RegExp(`\\bsecrets\\.${name}\\b`).test(line))
      ) {
        found.push({ workflow: workflow.name, secret: name });
      }
    }
  }
  return found;
}

/** Explains how to replace a long-lived token secret with trusted publishing. */
export function tokenSecretWarning(registry, { workflow, secret }) {
  return TRUSTED_REGISTRIES.includes(registry)
    ? `${workflow} reads secrets.${secret}; publish with ${TRUSTED_PUBLISHING_HINTS.get(registry) ?? `${registry} trusted publishing (id-token: write)`} and retain a rotated token as fallback`
    : `${workflow} reads secrets.${secret}; ensure a scoped expiring publishing token through gh-manager`;
}

/** Names of the long-lived token secrets that trusted publishing replaces. */
export function registryTokenSecrets(registry) {
  return TOKEN_SECRETS.get(registry) ?? [];
}

async function calledEnvironments(
  root,
  workflows,
  name,
  registry,
  visited,
  chain = [],
) {
  if (visited.has(name)) {
    return [];
  }
  const parsed = workflows.get(name);
  if (!parsed) {
    return [];
  }
  const seen = new Set([...visited, name]);
  const environments = [];
  for (const job of parsed.jobs) {
    const called = job.lines.find((line) => LOCAL_WORKFLOW.test(line));
    if (called) {
      environments.push(
        ...(await calledEnvironments(
          root,
          workflows,
          LOCAL_WORKFLOW.exec(called)[1],
          registry,
          seen,
          chain,
        )),
      );
    } else if (await jobPublishes(root, parsed, job, registry)) {
      // Exact reusable-workflow identity: each callee job that publishes.
      chain.push(`${[...seen].slice(1).join(" -> ")} -> ${job.name}`);
      environments.push(
        environmentName(
          childBlock(job.lines, childIndent(job.lines), "environment"),
        ),
      );
    }
  }
  return [...new Set(environments)];
}

/** Detect publication in one job, including scripts referenced by its commands. */
export async function jobPublishes(
  root,
  parsed,
  job,
  registry,
  pattern = JOB_PATTERNS.get(registry),
) {
  const executable = executableLines(job.lines);
  const evidence = RELEASE_EVIDENCE.get(registry);
  if (
    registry === "swiftpm" &&
    parsed.swiftScripts?.some((script) =>
      executable.some((line) => line.includes(`${script} publish`)),
    )
  ) {
    return true;
  }
  if (evidence) {
    return evidence.test(executable.join("\n"));
  }
  const start = job.lines.findIndex((line) => /^\s*steps:/.test(line));
  const defaults = [...parsed.header, ...job.lines.slice(0, start + 1)];
  const steps = job.lines
    .slice(start + 1)
    .join("\n")
    .split(/(?=^[ \t]*-\s+[\w-]+\s*:)/m);
  for (const step of steps) {
    const lines = step.split("\n");
    const commands = executableLines(lines);
    if (/changesets\/action@/.test(step)) {
      commands.push(
        ...lines
          .map((line) => CHANGESETS_PUBLISH.exec(line)?.[1])
          .filter(Boolean)
          .map(unquote),
      );
    }
    if (!commands.length) {
      continue;
    }
    if (
      registry === "nuget" &&
      /nuget[.]pkg[.]github[.]com|--source\s+["']?github\b/i.test(step)
    ) {
      continue;
    }
    const directories = workingDirectories([...defaults, ...lines]);
    if (await commandsPublish(root, directories, commands, registry, pattern)) {
      return true;
    }
  }
  return false;
}

const NPM_STAGE = /\bnpm\s+stage\s+publish\b/;
const NPM_DIRECT =
  /\b(?:npm|pnpm|changeset)\s+(?:-r\s+|--recursive\s+)?publish\b|JS-DevTools\/npm-publish/;
const WORKSPACE_PUBLISH =
  /\bchangeset\s+publish\b|\bnpm\s+publish\s+[^;&|]*--workspaces\b|\bpnpm\s+(?:-r|--recursive)\s+publish\b/;

export function workspacePublisher(root, line) {
  return commandsPublish(root, [""], [line], "npm", WORKSPACE_PUBLISH);
}

async function commandsPublish(
  root,
  directories,
  executable,
  registry,
  pattern,
) {
  if (publishingLine(executable, pattern)) {
    return true;
  }
  const scripts = [];
  const followed = new Map();
  const followsPublisher = async (commands) => {
    for (const line of commands) {
      for (const script of scriptReferences([line])) {
        if (!followed.has(script)) {
          const fromRoot =
            /\$(?:\{\w+\}|\w+|\{\{\s*github\.workspace\s*\}\})\/$/.test(
              line.slice(0, line.indexOf(script)),
            );
          followed.set(
            script,
            await readInside(root, fromRoot ? [""] : directories, script),
          );
        }
        const contents = followed.get(script);
        if (
          contents === null ||
          line.includes("--dry-run") ||
          checksScript(line, script, contents)
        ) {
          continue;
        }
        const lines = codeLines(contents, script);
        if (
          registry === "npm" &&
          pattern !== WORKSPACE_PUBLISH &&
          pattern !== NPM_STAGE &&
          /\bnpm\s*\(\s*["']publish["']/.test(lines.join("\n")) &&
          /execFile(?:Sync)?\(\s*["']npm["']/.test(contents)
        ) {
          return true;
        }
        if (
          pattern !== JOB_PATTERNS.get(registry)
            ? publishingLine(lines, pattern)
            : scriptPublishes(lines, registry, script)
        ) {
          return true;
        }
        for (const line of lines) {
          scripts.push(line);
        }
      }
    }
    return false;
  };
  if (await followsPublisher(executable)) {
    return true;
  }
  // A package script may run from the job, its changesets command, or a
  // script, as in `$\`npm run changeset:publish\``.
  for (const line of [...executable, ...scripts]) {
    if (line.includes("--dry-run")) {
      continue;
    }
    for (const match of line.matchAll(RUN_SCRIPT)) {
      if (!commandPosition(line.slice(0, match.index))) {
        continue;
      }
      const manifest = await readInside(root, directories, "package.json");
      const command =
        manifest === null
          ? null
          : packageScript(manifest, match[1] ?? match[2]);
      if (
        command &&
        (publishingLine([command], pattern) ||
          (await followsPublisher([command])))
      ) {
        return true;
      }
    }
  }
  return false;
}

function onlyCalled(header) {
  const block = childBlock(header, 0, "[\"']?on[\"']?");
  if (!block) {
    return false;
  }
  if (block.inline) {
    return /^\[?\s*workflow_call\s*\]?$/.test(unquote(block.inline));
  }
  const indent = childIndent(block.nested);
  const triggers = block.nested
    .filter((line) => line.trim() && indentOf(line) === indent)
    .map((line) =>
      line
        .trim()
        .replace(/^-\s*/, "")
        .replace(/\s*:.*$/, ""),
    );
  return (
    triggers.includes("workflow_call") &&
    triggers.every(
      (item) => item === "workflow_call" || item === "pull_request",
    )
  );
}

function publishingLine(lines, pattern) {
  if (!pattern) {
    return false;
  }
  const matcher = new RegExp(pattern.source, pattern.ignoreCase ? "gi" : "g");
  return lines.some(
    (line) =>
      !line.includes("--dry-run") &&
      [...line.matchAll(matcher)].some(
        (match) =>
          commandPosition(line.slice(0, match.index)) ||
          /^\s*-?\s*uses\s*:\s*['"]?[\w./-]*$/.test(line.slice(0, match.index)),
      ),
  );
}

/** Extract executable run blocks and action references; names and env values are inert. */
export function executableLines(lines) {
  const result = [];
  let blockIndent = null;
  let continued = false;
  for (const line of lines) {
    const indent = indentOf(line);
    if (blockIndent !== null && (line.trim() === "" || indent > blockIndent)) {
      const command = continued ? result.pop().slice(0, -1) + line : line;
      result.push(command);
      continued = /(?:^|[^\\])(?:\\\\)*\\$/.test(command);
      continue;
    }
    blockIndent = null;
    continued = false;
    if (/^\s*-?\s*uses\s*:/.test(line)) {
      result.push(line);
    }
    const match = /^\s*-?\s*run\s*:\s*(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    if (/^[|>][-+\d]*$/.test(match[1].trimEnd())) {
      blockIndent = indent + (line.trimStart().startsWith("-") ? 2 : 0);
    } else {
      result.push(unquote(match[1]));
    }
  }
  return result;
}

function codeLines(contents, script) {
  return stripComments(contents, script).split(/\r?\n/);
}

function scriptPublishes(lines, registry, script) {
  const pattern = new RegExp(JOB_PATTERNS.get(registry).source, "g");
  if (publishingLine(lines, pattern)) {
    return true;
  }
  const active = lines.filter((line) => !line.includes("--dry-run"));
  const commands = new Set();
  for (const line of active) {
    const declaration = /\b(?:const|let|var)\s+(\w+)\s*=/.exec(line);
    if (
      declaration &&
      new RegExp(pattern.source).test(line.slice(declaration.index))
    ) {
      commands.add(declaration[1]);
    }
    if (
      [...commands].some((name) =>
        new RegExp(
          `(?:exec(?:Sync)?|spawn(?:Sync)?|run|system)\\s*\\(\\s*${name}\\b`,
        ).test(line),
      )
    ) {
      return true;
    }
  }
  if (publishesWithWrapper(lines, registry, script)) {
    return true;
  }
  const patterns = SCRIPT_PATTERNS.get(registry);
  if (!patterns) {
    return false;
  }
  const [program, subcommand] = patterns;
  const variables = new Set();
  for (const line of active) {
    const declaration = /\b(?:const|let|var)\s+(\w+)\s*=/.exec(line);
    if (declaration && program.test(line.slice(declaration.index))) {
      variables.add(declaration[1]);
    }
  }
  return lines.some((line, index) => {
    const nearby = lines.slice(index, index + SCRIPT_WINDOW);
    return (
      (program.test(line) ||
        [...variables].some((name) =>
          new RegExp(`\\b${name}\\b`).test(nearby.slice(0, 3).join("\n")),
        )) &&
      /(?:exec|spawn|run|Command::new|subprocess|system|(?:npm|pnpm|yarn)\s*\(\s*\[)/.test(
        line,
      ) &&
      !nearby.some((line) => line.includes("--dry-run")) &&
      nearby.some((line) => subcommand.test(line))
    );
  });
}

function packageScript(contents, name) {
  try {
    const command = JSON.parse(contents).scripts?.[name];
    return typeof command === "string" ? command : null;
  } catch {
    return null;
  }
}

/** Lists repository script paths that a job's lines run, such as `node x.mjs`. */
export function scriptReferences(lines) {
  const references = new Set();
  for (const line of lines) {
    // A release can run a copy of a script under a runtime directory.
    // Only the literal suffix can be resolved against the checkout.
    const text = line.replace(
      /\$\{\{\s*github\.workspace\s*\}\}/g,
      "$GITHUB_WORKSPACE",
    );
    for (const token of text.split(/[\s"'=;()|&]+/)) {
      const reference = token.replace(/^\$(?:\{\w+\}|\w+)\//, "");
      if (SCRIPT_REFERENCE.test(reference)) {
        references.add(reference);
      }
    }
  }
  return [...references];
}

function checksScript(line, script, contents) {
  // A script with an argv-based release dispatcher also serves preflight and
  // verification steps. Those explicit subcommands do not publish.
  if (!/\bprocess\.argv\b/.test(contents)) {
    return false;
  }
  const suffix = line.slice(line.indexOf(script) + script.length);
  return /^["']?\s+["']?(?:check|verify|preflight)(?:["'\s;&|]|$)/.test(suffix);
}

function workingDirectories(lines) {
  const directories = [];
  for (const line of lines) {
    const value = /^\s*(?:-\s+)?working-directory\s*:\s*(.+?)\s*$/.exec(
      line,
    )?.[1];
    const directory = value && unquote(value);
    if (
      directory &&
      !directory.includes("${{") &&
      !directories.includes(directory)
    ) {
      directories.push(directory);
    }
  }
  return [directories.at(-1) ?? ""];
}

export async function readInside(root, directories, file) {
  // Compare real paths with the real root: a checkout reached through a
  // symlink (macOS's /var, a Windows short name) resolves elsewhere.
  const realRoot = await realpath(root).catch(() => null);
  if (!realRoot) {
    return null;
  }
  for (const directory of directories) {
    const candidate = path.resolve(root, directory, file);
    if (!isInside(root, candidate)) {
      continue;
    }
    try {
      const resolved = await realpath(candidate);
      if (!isInside(realRoot, resolved)) {
        continue;
      }
      const metadata = await stat(resolved);
      if (metadata.isFile() && metadata.size <= MAX_SCRIPT_BYTES) {
        return await readFile(resolved, "utf8");
      }
    } catch {
      // A reference that does not exist in the checkout is not a script.
    }
  }
  return null;
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

function childIndent(lines) {
  const first = lines.find((line) => line.trim());
  return first === undefined ? 0 : indentOf(first);
}

function childBlock(lines, indent, key) {
  const expression = new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`);
  const start = lines.findIndex(
    (line) => indentOf(line) === indent && expression.test(line),
  );
  if (start === -1) {
    return null;
  }
  const nested = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && indentOf(line) <= indent) {
      break;
    }
    nested.push(line);
  }
  return { inline: stripComment(expression.exec(lines[start])[1]), nested };
}

function grantsIdToken(block) {
  if (!block) {
    return null;
  }
  const inline = unquote(block.inline);
  if (inline) {
    return (
      inline === "write-all" ||
      (inline.startsWith("{") && /\bid-token\s*:\s*['"]?write\b/.test(inline))
    );
  }
  return block.nested.some((line) =>
    /^\s*id-token\s*:\s*['"]?write\b/.test(line),
  );
}

function environmentName(block) {
  if (!block) {
    return null;
  }
  let value = block.inline;
  if (value.startsWith("{")) {
    value = /\bname\s*:\s*([^,}]+)/.exec(value)?.[1] ?? "";
  } else if (!value) {
    value =
      block.nested
        .map((line) => /^\s*name\s*:\s*(.+)$/.exec(line)?.[1])
        .find(Boolean) ?? "";
  }
  value = unquote(stripComment(value));
  return value && !value.includes("${{") ? value : null;
}

function stripComment(value) {
  return value.replace(/\s+#.*$/, "").trim();
}

function unquote(value) {
  return value.trim().replace(/^(['"])(.*)\1$/, "$2");
}
