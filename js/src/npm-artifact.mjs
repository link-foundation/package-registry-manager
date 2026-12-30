import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, createReadStream } from "node:fs";
import path from "node:path";

export function prepareBuild(cwd, worktree) {
  const { scripts = {} } = JSON.parse(
    readFileSync(path.join(cwd, "package.json"), "utf8"),
  );
  const hooks = ["prepare", "prepack"].filter((key) => scripts[key]);
  if (!hooks.length) {
    return;
  }
  const pin = process.env.PRM_REVIEWED_NPM_BUILD;
  const message = `Review ${hooks.join(
    ", ",
  )} and dependencies, then set PRM_REVIEWED_NPM_BUILD to the full reviewed commit SHA to build in the disposable worktree.`;
  if (
    !pin ||
    !worktree ||
    !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(pin) ||
    path.relative(realpathSync(worktree), realpathSync(cwd)).startsWith("..") ||
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
    }).trim() !== pin
  ) {
    throw new Error(message);
  }
  const npm = (args) =>
    execFileSync("npm", args, {
      cwd,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
  npm(["ci", "--ignore-scripts"]);
  for (const hook of hooks.reverse()) {
    npm(["run", "--ignore-scripts", hook]);
  }
}

export function validateExports(exports, files) {
  if (exports === undefined || exports === null) {
    return;
  }
  if (typeof exports === "object") {
    for (const target of Object.values(exports)) {
      validateExports(target, files);
    }
    return;
  }
  if (
    typeof exports !== "string" ||
    !exports.startsWith("./") ||
    exports.split("/").includes("..")
  ) {
    throw new Error("Invalid package export target");
  }
  const pattern = new RegExp(
    `^${exports
      .slice(2)
      .split("*")
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".+")}$`,
  );
  if (!files.some((file) => pattern.test(file.path))) {
    throw new Error(
      `Missing packed export ${
        exports
      }. Build the generated files and check the package files allowlist before publishing.`,
    );
  }
}

export async function artifactDigest(file, expected) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  const integrity = `sha512-${hash.digest("base64")}`;
  if (expected && expected !== integrity) {
    throw new Error("Packed artifact SHA-512 changed before publication");
  }
  return integrity;
}

export function checkFetchedBuild(
  plan,
  pin = process.env.PRM_REVIEWED_NPM_BUILD,
) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: plan.repository.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const sha = git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
  if (plan.package.generated_alias || plan.package.generated_artifact) {
    return sha;
  }
  const manifest = JSON.parse(git(["show", `${sha}:${plan.package.manifest}`]));
  const hooks = ["prepack", "prepare"].filter((key) => manifest.scripts?.[key]);
  if (hooks.length && sha !== pin) {
    throw new Error(
      `Fetched revision differs from build review. Review ${hooks.join(", ")} and dependencies, then resume with PRM_REVIEWED_NPM_BUILD=${sha}.`,
    );
  }
  return sha;
}
