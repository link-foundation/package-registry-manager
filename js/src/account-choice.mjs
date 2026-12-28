import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
function option(args, key) {
  return args.flatMap((a, i) =>
    a === key
      ? [args[i + 1]]
      : a.startsWith(`${key}=`)
        ? [a.slice(key.length + 1)]
        : [],
  );
}
function scope(args) {
  const roots = option(args, "--repository");
  return [
    process.cwd(),
    args,
    (roots.length ? roots : ["."]).map((root) => {
      const cwd = resolve(root);
      const remote = spawnSync("git", ["remote", "get-url", "origin"], {
        cwd,
        encoding: "utf8",
      }).stdout;
      let config;
      try {
        config = readFileSync(
          join(cwd, ".package-registry-manager.json"),
          "utf8",
        );
      } catch {
        config = null;
      }
      return [cwd, remote, config];
    }),
  ];
}

// Only opaque references and digests persist. A change to the operation,
// repository, account set or chosen profile invalidates the checkpoint.
export function selectAccount(
  candidates,
  registry,
  kind,
  args = process.argv.slice(2),
  failed,
) {
  const env = kind === "github" ? "PRM_GITHUB_CHOICE" : "PRM_SIGN_IN_CHOICE";
  const ref = process.env[env];
  const identity = (c) =>
    hash([c.browser, c.profile, c.login, c.provider, c.method, c.credential]);
  const distinct = new Map(candidates.map((c) => [identity(c), c]));
  if (!failed && !ref && distinct.size < 2) {
    return candidates[0];
  }
  const dir = join(
    process.env.PRM_STATE_DIR ||
      join(homedir(), ".local", "state", "package-registry-manager"),
    "choices",
  );
  const binding = hash([
    kind,
    registry,
    scope(args),
    kind === "profile" ? process.env.PRM_SELECTED_GITHUB_ACTOR : undefined,
    Array.from(distinct.keys()).sort(),
  ]);
  // Omit the failed source from the menu only. Resume still revalidates
  // the entire discovery set, including that source, before any import.
  if (failed) {
    distinct.delete(identity(failed));
    if (!distinct.size) {
      throw new Error(
        "Selected session could not be verified. Choose another source explicitly.",
      );
    }
  }
  let choices;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      (process.platform !== "win32" &&
        ((stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid()))
    ) {
      throw new Error("unsafe state");
    }
    if (!failed && ref && /^[a-f0-9-]{36}$/.test(ref)) {
      try {
        const record = JSON.parse(readFileSync(join(dir, ref), "utf8"));
        if (
          record.binding === binding &&
          record.expires > Date.now() &&
          distinct.has(record.id)
        ) {
          return distinct.get(record.id);
        }
      } catch {
        /* Missing or locked checkpoints require a fresh choice. */
      }
    }
    choices = Array.from(distinct, ([id, c], i) => {
      const reference = randomUUID();
      writeFileSync(
        join(dir, reference),
        JSON.stringify({ binding, id, expires: Date.now() + 300000 }),
        { mode: 0o600, flag: "wx" },
      );
      const mask = (s) =>
        s ? `${String(s).slice(0, 1)}***${String(s).slice(-1)}` : "unknown";
      return {
        number: i + 1,
        registry,
        account: mask(c.login),
        method: kind === "github" ? "gh" : (c.method ?? "browser session"),
        provider: kind === "github" ? "github.com" : (c.provider ?? registry),
        browser: c.browser,
        profile: mask(c.profile),
        reference,
      };
    });
  } catch {
    const reason =
      "Secure account storage unavailable. Set PRM_STATE_DIR to a private writable directory and retry.";
    throw Object.assign(new Error(reason), {
      selection: {
        status: "selection_required",
        error: "storage_unavailable",
        reason,
        choices: [],
      },
    });
  }
  const result = {
    status: "selection_required",
    reason: failed
      ? "Selected session could not be verified. Choose a remaining profile explicitly."
      : ref
        ? "stale or unavailable"
        : "multiple accounts",
    choices,
    resume: `${env}=<reference> followed by the same command`,
  };
  throw Object.assign(new Error("selection_required: choose one account"), {
    selection: result,
  });
}

export function githubActor(args) {
  const env = process.env;
  if (
    !args.some((a) =>
      ["--execute", "--org", "--user", "--scan-checkpoint"].includes(
        a.split("=")[0],
      ),
    ) ||
    args.some((a) =>
      ["--offline", "--help", "--version", "--dry-run"].includes(a),
    )
  ) {
    return;
  }
  if (env.GH_TOKEN || env.GITHUB_TOKEN || env.GH_MANAGER_TOKEN) {
    if (env.PRM_GITHUB_CHOICE) {
      throw new Error(
        "Remove explicit GitHub tokens before resuming a GitHub account choice",
      );
    }
    return;
  }
  const gh = (argv, environment = env) =>
    spawnSync("gh", argv, {
      encoding: "utf8",
      env: environment,
    }).stdout?.trim();
  const status = gh([
    "auth",
    "status",
    "--json",
    "hosts",
    "--hostname",
    "github.com",
  ]);
  const accounts =
    (status ? JSON.parse(status).hosts?.["github.com"] : []) ?? [];
  const candidates = accounts
    .filter((a) => a.state === "success" && a.login)
    .map((a) => ({ login: a.login.toLowerCase() }));
  if (!env.PRM_GITHUB_CHOICE && accounts.length < 2) {
    return;
  }
  if (candidates.length < accounts.length) {
    throw new Error(
      "GitHub account unavailable. Unlock or repair gh authentication before continuing.",
    );
  }
  const actor = selectAccount(candidates, "github", "github", args);
  const token = gh([
    "auth",
    "token",
    "--hostname",
    "github.com",
    "--user",
    actor.login,
  ]);
  const selected = {
    GH_TOKEN: token,
    GH_MANAGER_TOKEN: token,
    PRM_SELECTED_GITHUB_ACTOR: hash(actor.login),
  };
  if (
    !token ||
    gh(["api", "user", "--jq", ".login"], {
      ...env,
      ...selected,
    })?.toLowerCase() !== actor.login
  ) {
    throw new Error("Selected GitHub actor could not be verified");
  }
  return selected;
}
