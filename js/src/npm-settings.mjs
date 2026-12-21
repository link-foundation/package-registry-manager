import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultBrowserProfile } from "./profile.mjs";
import { trustNpmSpec } from "./prerequisites.mjs";
import { publisherIdentities } from "./repository-identity.mjs";

// A receipt is positive evidence only, never authorization to replace another
// publisher. A live answer supersedes it, including an empty trust list.
function receipt(name, options) {
  const base =
    options.receiptDirectory ??
    path.join(path.dirname(defaultBrowserProfile()), "npm-trust");
  return path.join(base, `${encodeURIComponent(name)}.json`);
}

export async function rememberPublisher(item, options) {
  const file = receipt(item.name, options);
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const { repository, workflow, environment } = item.configured_publishers[0];
    await writeFile(
      file,
      JSON.stringify({
        created: Date.now(),
        publisher: { repository, workflow, environment },
      }),
      { mode: 0o600 },
    );
  } catch (error) {
    if (options.verbose) {
      console.error("Could not save npm publisher receipt:", error.message);
    }
  }
}

export function parseNpmSettings(output) {
  if (typeof output !== "string") {
    return;
  }
  const parsed = publisherIdentities(output);
  if (
    parsed.length ||
    /^\s*\[\s*\]\s*$|no trusted publisher|no trust configurations found/i.test(
      output,
    )
  ) {
    return parsed;
  }
}

export async function npmSettings(item, repository, output, options) {
  const file = receipt(item.name, options);
  const entries = parseNpmSettings(output);
  if (entries) {
    await rm(file, { force: true }).catch(() => {});
    return entries;
  }
  try {
    const { created, publisher } = JSON.parse(await readFile(file, "utf8"));
    const age = Date.now() - created;
    if (
      age >= 0 &&
      age < 7200000 &&
      publisher.repository.toLowerCase() ===
        `${repository.github_owner}/${repository.github_repository}`.toLowerCase() &&
      publisher.workflow === (options.workflow ?? item.workflow) &&
      (publisher.environment ?? null) ===
        (options.publisherEnvironment ?? item.environment ?? null)
    ) {
      item.publisher_settings_reason = "recently confirmed npm publisher";
      return [publisher];
    }
  } catch {
    // No readable receipt. Unknown settings are not an empty list.
  }
  const approved = await options.readNpmPublishers?.(item, repository);
  if (approved?.length === 1) {
    await rememberPublisher(
      { ...item, configured_publishers: approved },
      options,
    );
  }
  return approved;
}

// Reuse setup's TTY shim, browser watcher and fresh-link retries. npm with
// --json buffers the approval link until exit, so parse human output.
export async function approveNpmList(item, repository, options) {
  const { SetupSession } = await import("./setup.mjs");
  const session = new SetupSession(
    { package: item, registry: "npm", steps: [] },
    { ...options, repository: repository.root, log: console.error },
  );
  try {
    const result = await session.runProcess(
      {
        id: "check-trust",
        cwd: ".",
        command: {
          program: "npx",
          args: [
            "-y",
            trustNpmSpec(process.versions.node),
            "trust",
            "list",
            item.name,
            "--browser=false",
          ],
        },
      },
      false,
    );
    if (result.code === 0) {
      return parseNpmSettings(result.stdout);
    }
  } catch (error) {
    if (options.verbose) {
      console.error("npm publisher settings unavailable:", error.message);
    }
  } finally {
    session.unregisterCleanup?.();
    await session.cleanup();
  }
}
