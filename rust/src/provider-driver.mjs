// Shared by both packages. Only structured, redacted results cross stdio.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { branchEvidence } from "./branch-health.mjs";
import { releaseChain } from "./nuget-proof.mjs";

async function client(version) {
  for (const dir of process.env.PATH.split(path.delimiter)) {
    const root = path.resolve(dir, "../@link-foundation/gh-manager");
    try {
      const pkg = JSON.parse(
        await readFile(path.join(root, "package.json"), "utf8"),
      );
      if (pkg.version === version) {
        return import(pathToFileURL(path.join(root, "src/index.js")).href);
      }
    } catch {
      /* Skip unrelated PATH entries. */
    }
  }
  throw new Error("Pinned GitHub client missing");
}

async function services(version) {
  const gh = await client(version);
  const { token } = gh.resolveToken();
  const rest = gh.createRestClient({ token });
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
      /\.nuspec$/i.test(pkg.manifest) ? "--verify-native" : "--verify-public",
      pkg.name,
      version,
    ],
    { timeout: 180000 },
  );
  return true;
}

export async function providerOperation(input, github) {
  if (input.operation === "chain") {
    const api = github ?? (await services(input.client));
    return releaseChain({ ...input, read: (path) => api.rest.request(path) });
  }
  if (input.operation === "status") {
    try {
      return await branchEvidence(
        input,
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
    process.stdout.write(
      JSON.stringify(await providerOperation(JSON.parse(source))),
    );
  } catch {
    process.exitCode = 1;
  }
}
