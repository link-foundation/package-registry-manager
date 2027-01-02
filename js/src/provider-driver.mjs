import { centralSelection } from "./central-recovery.mjs";
// Shared by both packages. Only structured, redacted results cross stdio.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { branchEvidence } from "./branch-health.mjs";
import { releaseChain } from "./nuget-proof.mjs";

async function client(version, dependency) {
  for (const dir of process.env.PATH.split(path.delimiter)) {
    const root = path.resolve(dir, "../@link-foundation/gh-manager");
    try {
      const pkg = JSON.parse(
        await readFile(path.join(root, "package.json"), "utf8"),
      );
      if (pkg.version === version) {
        const file = path.join(root, "src/index.js");
        return import(
          pathToFileURL(
            dependency ? createRequire(file).resolve(dependency) : file,
          ).href
        );
      }
    } catch {
      /* Skip unrelated PATH entries. */
    }
  }
  throw new Error("Pinned GitHub client missing");
}

async function services(version, input) {
  const gh = version
    ? await client(version)
    : await import("@link-foundation/gh-manager");
  let rest;
  if (input) {
    const [resume, choice] = input.githubAccount?.split(":") ?? [];
    const selected = await gh.resolveActor({
      operation: JSON.stringify([
        input.root,
        input.slug,
        input.registry,
        input.auditProvider,
        input.publish,
        input.environment,
        input.remote,
      ]),
      resume,
      choice,
    });
    if (selected.status === "selection_required") {
      const pause = new Error("selection-required");
      pause.selection = {
        ok: false,
        reason: "select-github-account",
        choices: selected.choices.map(({ label, number }) => ({
          label,
          reference: `${selected.resume}:${number}`,
        })),
        resume: "--github-account REFERENCE",
      };
      throw pause;
    }
    if (!selected.token?.token) {
      if (input.onboarding) {
        return null;
      }
      throw new Error("GitHub login required");
    }
    rest =
      selected.rest ?? gh.createRestClient({ token: selected.token.token });
  } else {
    rest = gh.createRestClient({ token: gh.resolveToken().token });
  }
  const context = { rest, log: { debug() {} } };
  return {
    rest,
    runs: gh.createRunManager(context),
    variables: (scope) => gh.createVariableManager({ ...context, scope }),
    secrets: (scope) => {
      if (typeof scope.repo === "string") {
        const [owner, name] = scope.repo.split("/");
        scope = { ...scope, repo: { owner, name } };
      }
      return gh.createSecretManager({ ...context, scope });
    },
  };
}

async function verifyPublic(pkg, version) {
  if (!/^[\w.-]+$/.test(pkg.name) || !/^[0-9][\w.+-]*$/.test(version)) {
    return false;
  }
  await promisify(execFile)(
    "python3",
    [
      "-I",
      fileURLToPath(new URL("./nuget-publish.py", import.meta.url)),
      /\.nuspec$/i.test(pkg.manifest) ? "--verify-native" : "--verify-download",
      pkg.name,
      version,
    ],
    { timeout: 180000 },
  );
  return true;
}

export async function providerOperation(input, github) {
  if (input.operation === "npm-artifact") {
    const { npmArtifact } = await import("./npm-consumer.mjs");
    return npmArtifact(
      input.name,
      input.version,
      {},
      undefined,
      input.registry,
    );
  }
  if (["describe", "setup"].includes(input.operation)) {
    const { describe, providerSetup } = await import("./provider-setup.mjs");
    const load = (name) =>
      input.client ? client(input.client, name) : import(name);
    if (input.operation === "describe") {
      return describe(input, () => github ?? services(input.client), load);
    }
    try {
      return await providerSetup(
        input,
        () => github ?? services(input.client, input),
        load,
      );
    } catch (error) {
      return (
        error.selection ?? {
          ok: false,
          reason:
            error.message === "GitHub login required"
              ? "github-login-required"
              : "provider-unavailable",
        }
      );
    }
  }
  if (input.operation === "central-recovery") {
    const { parse } = input.client
      ? await client(input.client, "yaml")
      : await import("yaml");
    return centralSelection(
      input,
      github ?? (await services(input.client)),
      parse,
    );
  }
  if (input.operation === "chain") {
    const api = github ?? (await services(input.client));
    return releaseChain({ ...input, read: (path) => api.rest.request(path) });
  }
  if (input.operation === "status") {
    try {
      return await branchEvidence(
        {
          ...input,
          loadYaml:
            input.loadYaml ??
            (() =>
              input.client ? client(input.client, "yaml") : import("yaml")),
        },
        github ?? (await services(input.client)),
        verifyPublic,
      );
    } catch {
      if (input.health) {
        input.report.ci_health = { state: "unavailable" };
      }
      return input.report;
    }
  }
  throw new Error("Unknown operation");
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    let source = "";
    for await (const chunk of process.stdin) {
      source += chunk;
    }
    const input = JSON.parse(source);
    if (input.operation === "setup" && input.execute) {
      process.chdir((await import("node:os")).homedir());
    }
    process.stdout.write(JSON.stringify(await providerOperation(input)));
  } catch {
    process.exitCode = 1;
  }
}
