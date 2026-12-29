import path from "node:path";
import { stat } from "node:fs/promises";
import { invoke, isolated } from "./conan-runtime.mjs";
import { effectiveSecret } from "./conan-integrations.mjs";
import { chooseAccount } from "./provider-accounts.mjs";
import { onboard } from "./provider-browser.mjs";

function address(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      !url.password &&
      !url.username &&
      !url.search &&
      !url.hash
    ) {
      return url.href.replace(/\/$/, "");
    }
  } catch {
    /* A destination must be an HTTPS URL. */
  }
  return null;
}
const safeName = /^[a-z0-9][\w.+-]*$/i;
const center = (url) => /^https:\/\/center2?\.conan\.io$/.test(url);
export function destination(remotes, name, url) {
  const candidates = remotes.filter(
    (r) =>
      r.enabled &&
      r.verify_ssl &&
      safeName.test(r.name) &&
      address(r.url) &&
      (!url || address(r.url) === address(url)) &&
      (!name || r.name === name),
  );
  if (candidates.length !== 1) {
    return {
      status: "blocked",
      reason: candidates.length ? "select-remote" : "configure-native-remote",
      choices: candidates.map((r) => r.name),
      resume: "--conan-remote NAME",
    };
  }
  const remote = candidates[0];
  const link = address(remote.url);
  if (remote.recipes_only && !center(link)) {
    return { status: "blocked", reason: "recipes-only" };
  }
  return {
    name: remote.name,
    url: link,
    channel: center(link) ? "conan-center-index" : "remote",
  };
}

export function binary(graph, ref) {
  const nodes = Object.values(graph.graph?.nodes ?? {}).filter(
    (n) => n.ref?.split("#")[0] === ref,
  );
  if (nodes.length !== 1) {
    return null;
  }
  const { ref: full, package_id: id, prev } = nodes[0];
  const revision = full.split("#")[1]?.split("%")[0];
  if (
    ![revision, id, prev].every(
      (v) => typeof v === "string" && /^[a-f0-9]{32,64}$/i.test(v),
    )
  ) {
    return null;
  }
  return {
    ref,
    revision,
    id,
    prev,
    pattern: `${ref}#${revision}:${id}#${prev}`,
  };
}

export function presence(list, remote, target) {
  const data = list?.[remote];
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error) {
    return "unavailable";
  }
  const { ref, revision, id, prev } = target;
  if (!Object.hasOwn(data, ref)) {
    return "missing";
  }
  const revisions = data[ref]?.revisions;
  if (!revisions || !Object.keys(revisions).length) {
    return "unavailable";
  }
  if (!revisions[revision]) {
    return "revision-conflict";
  }
  const packages = revisions[revision].packages;
  if (!packages) {
    return "unavailable";
  }
  if (!packages[id]) {
    return "missing-binary";
  }
  if (!packages[id].revisions) {
    return "unavailable";
  }
  return packages[id].revisions[prev] ? "present" : "binary-conflict";
}

export async function publishRecipe(input, io) {
  const { packages, execute } = input;
  const recipes = packages.filter(
    (p) => p.registry === "conan" && p.publishable !== false,
  );
  const blocked = (reason, detail = {}) => ({
    status: "blocked",
    reason,
    ...detail,
  });
  if (!recipes.length) {
    return blocked("no-recipe");
  }
  if (recipes.length !== 1) {
    return blocked("select-package");
  }
  const pkg = { ...recipes[0] };
  if (input.contribution && !pkg.version) {
    pkg.version = input.version;
  }
  if (!safeName.test(pkg.name) || !pkg.version || !safeName.test(pkg.version)) {
    return blocked("exact-version-required");
  }
  const ref = `${pkg.name}/${pkg.version}`;
  if (!execute) {
    return {
      status: "planned",
      ref,
      steps: input.contribution
        ? [
            "verify-fork-and-branch",
            "create-and-test",
            "propose-recipe",
            "verify-merged-revisions",
            "install-clean",
          ]
        : [
            "resolve-remote",
            "verify-access",
            "reconcile-ci",
            "create-and-test",
            "upload-missing-only",
            "check-revisions",
            "install-clean",
          ],
    };
  }
  const remote = await io.resolve(pkg);
  if (remote.status) {
    return remote;
  }
  if (remote.channel === "conan-center-index") {
    const contribution = await io.contribute(pkg, ref);
    if (!contribution.merged) {
      return contribution;
    }
    const built = binary(await io.create(pkg), ref);
    if (!built) {
      return blocked("unverified-build");
    }
    const installed = binary(await io.install(remote, built), ref);
    if (
      installed?.revision !== built.revision ||
      installed.id !== built.id ||
      presence(await io.list(remote, ref), remote.name, installed) !== "present"
    ) {
      return blocked("upstream-publication-unverified", { contribution });
    }
    return {
      status: "verified",
      channel: remote.channel,
      contribution,
      target: installed,
      consumer: "verified",
    };
  }
  if (input.contribution) {
    return blocked("conan-center-remote-required");
  }
  const login = await io.login(remote);
  if (login.status !== "verified") {
    return login;
  }
  const target = binary(await io.create(pkg), ref);
  if (!target) {
    return blocked("unverified-build");
  }
  const check = async () =>
    presence(await io.list(remote, ref), remote.name, target);
  const before = await check();
  const missing = ["missing", "missing-binary"].includes(before);
  if (before !== "present" && !missing) {
    return blocked(before);
  }
  if (missing) {
    const permission = await io.permission(remote, target);
    if (permission !== "verified") {
      return blocked(permission);
    }
  }
  const ci = await io.reconcile(pkg, remote);
  if (ci.status === "blocked") {
    return blocked("ci-configuration", { ci });
  }
  if (missing) {
    const latest = await check();
    if (latest === before) {
      await io.upload(remote, target);
    } else if (latest !== "present") {
      return blocked("remote-changed");
    }
    if ((await check()) !== "present") {
      return blocked("upload-unverified");
    }
  }
  const consumer = binary(await io.install(remote, target), ref);
  if (consumer?.pattern !== target.pattern) {
    return blocked("install-unverified");
  }
  return {
    status: "verified",
    channel: remote.channel,
    remote: remote.name,
    target,
    ci,
    previous: before,
    consumer: "verified",
  };
}

const command = (args, options) =>
  invoke("conan", [...args, "-cc", "core:non_interactive=True"], {
    ...options,
    env: {
      ...(process.env.CONAN_HOME
        ? { CONAN_HOME: path.resolve(process.env.CONAN_HOME) }
        : {}),
      ...options?.env,
    },
  });
const json = async (args, options) =>
  JSON.parse(await command([...args, "--format=json"], options));
const credentials = ["CONAN_LOGIN_USERNAME", "CONAN_PASSWORD"];
export async function remoteRuntime(input, github, load) {
  const { root, slug, environment } = input;
  const scope = { repo: slug, ...(environment ? { environment } : {}) };
  const secrets = Object.fromEntries(
    credentials.map((k) => [k, process.env[k]]),
  );
  let configured, actor;
  const native = async () => json(["remote", "list"]);
  const io = {
    async resolve(pkg) {
      configured = slug
        ? (await github.variables(scope).effective("CONAN_REMOTE_URL")).value
        : null;
      const urls = [
        process.env.CONAN_REMOTE_URL,
        pkg.distribution?.remote,
        configured,
      ].filter(Boolean);
      if (
        urls.some((url) => !address(url) || address(url) !== address(urls[0]))
      ) {
        return { status: "blocked", reason: "remote-mismatch" };
      }
      const selected = destination(
        await native(),
        input.remote ??
          process.env.PRM_CONAN_REMOTE ??
          pkg.distribution?.remote_name,
        urls[0],
      );
      // Only a user-selected native remote or an explicit user URL can
      // receive credentials from this process. Repository data is not consent.
      if (
        !selected.status &&
        selected.channel === "remote" &&
        secrets.CONAN_PASSWORD &&
        !(
          input.remote ||
          process.env.PRM_CONAN_REMOTE ||
          process.env.CONAN_REMOTE_URL
        )
      ) {
        return {
          status: "blocked",
          reason: "confirm-remote",
          choices: [selected.name],
          resume: "--conan-remote NAME",
        };
      }
      return selected;
    },
    async login(remote) {
      const users = async () =>
        (await json(["remote", "list-users"])).filter(
          (u) => u.name === remote.name,
        );
      const current = await users();
      const selection = chooseAccount(
        [...current.map((u) => u.user_name), secrets.CONAN_LOGIN_USERNAME],
        input.choice,
      );
      if (selection.status) {
        return selection;
      }
      actor = selection.account;
      if (!current.some((u) => u.authenticated && u.user_name === actor)) {
        if (
          !actor ||
          actor !== secrets.CONAN_LOGIN_USERNAME ||
          !secrets.CONAN_PASSWORD
        ) {
          if (input.register && !input.noBrowser) {
            const signup = await onboard(
              input,
              github,
              await load("browser-commander"),
            );
            if (signup.status !== "verified") {
              return signup;
            }
          }
          return {
            status: "blocked",
            reason: "administrator-managed or native login required",
            resume: "conan remote auth NAME --force --strict",
          };
        }
        try {
          await command(
            ["remote", "auth", remote.name, "--force", "--strict"],
            { env: secrets },
          );
        } catch {
          return { status: "blocked", reason: "login-expired" };
        }
        if (
          !(await users()).some((u) => u.authenticated && u.user_name === actor)
        ) {
          return { status: "blocked", reason: "login-unverified" };
        }
      }
      return { status: "verified" };
    },
    async create(pkg) {
      const cwd = path.resolve(root, path.dirname(pkg.manifest));
      if (
        !(await stat(path.join(cwd, "test_package", "conanfile.py"))).isFile()
      ) {
        throw new Error("test-package-required");
      }
      const args = ["create", ".", "--build=missing"];
      if (input.contribution) {
        args.push(`--name=${pkg.name}`, `--version=${pkg.version}`);
      }
      return json(args, { cwd, timeout: 900000 });
    },
    list: (remote, ref) => json(["list", `${ref}#*:*#*`, "-r", remote.name]),
    async permission(remote, target) {
      // A dry run checks the artifact selection but does not demonstrate deploy access.
      const match =
        /^(https:\/\/[^/]+\/artifactory)\/api\/conan\/([\w.-]+)$/.exec(
          remote.url,
        );
      if (
        !match ||
        !actor ||
        secrets.CONAN_LOGIN_USERNAME !== actor ||
        !secrets.CONAN_PASSWORD
      ) {
        return "write-permission-unknown";
      }
      const response = await fetch(
        `${match[1]}/api/storage/${match[2]}?permissions`,
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`${actor}:${secrets.CONAN_PASSWORD}`).toString("base64")}`,
          },
          redirect: "error",
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!response.ok) {
        return response.status === 403
          ? "access-denied"
          : "write-permission-unknown";
      }
      const permissions = (await response.json()).principals?.users?.[actor];
      if (!permissions) {
        return "write-permission-unknown";
      }
      if (!permissions.includes("w")) {
        return "read-only";
      }
      await command([
        "upload",
        target.pattern,
        "-r",
        remote.name,
        "--check",
        "--dry-run",
        "-c",
      ]);
      return "verified";
    },
    async reconcile(pkg, remote) {
      const workflows = pkg.distribution?.workflows ?? [];
      if (!slug || !workflows.length) {
        return {
          status: input.configure ? "blocked" : "unknown",
          action: "configure-reviewed-upload-workflow",
          required: {
            permissions: { contents: "read" },
            variable: "CONAN_REMOTE_URL",
            secrets: credentials,
          },
        };
      }
      for (const { workflow } of workflows) {
        if (!/^[\w.-]+\.ya?ml$/.test(workflow)) {
          return { status: "blocked", reason: "invalid-workflow" };
        }
        const active = await github.rest.request(
          `/repos/${slug}/actions/workflows/${workflow}`,
        );
        if (
          active.state !== "active" ||
          active.path !== `.github/workflows/${workflow}`
        ) {
          return { status: "blocked", reason: "enable-upload-workflow" };
        }
        const file = await github.rest.request(
          `/repos/${slug}/contents/${active.path}`,
        );
        const source = await invoke("git", ["show", `HEAD:${active.path}`], {
          cwd: root,
        });
        if (
          !file.content ||
          Buffer.from(file.content, "base64").toString("utf8") !== source ||
          !/conan\s+upload/.test(source)
        ) {
          return { status: "blocked", reason: "align-upload-workflow" };
        }
      }
      const names = credentials.filter((name) =>
        workflows.some((w) => w.credential_names?.includes(name)),
      );
      const missing = [];
      for (const name of names) {
        if (
          (await effectiveSecret(github, slug, name, environment)).scope ===
          "missing"
        ) {
          missing.push(name);
        }
      }
      const variable =
        !configured &&
        workflows.some((w) => w.remote_variable === "CONAN_REMOTE_URL");
      if (!variable && !missing.length) {
        return { status: "configured" };
      }
      if (
        !input.configure ||
        missing.some((name) => !secrets[name]) ||
        actor !== secrets.CONAN_LOGIN_USERNAME
      ) {
        return {
          status: "blocked",
          missing,
          variable,
          resume: "--configure-conan",
        };
      }
      if (variable) {
        await github.variables(scope).ensure("CONAN_REMOTE_URL", remote.url);
      }
      for (const name of missing) {
        if (!(await github.secrets(scope).set(name, secrets[name])).verified) {
          return { status: "blocked" };
        }
      }
      return {
        status: "configured",
        changed: [...missing, ...(variable ? ["CONAN_REMOTE_URL"] : [])],
      };
    },
    async upload(remote, target) {
      const check = destination(await native(), remote.name, remote.url);
      if (check.status) {
        throw new Error("remote-changed");
      }
      await command(
        ["upload", target.pattern, "-r", remote.name, "--check", "-c"],
        { timeout: 600000 },
      );
    },
    install: (remote, target) =>
      isolated((cwd) =>
        json(
          [
            "install",
            `--requires=${target.ref}#${target.revision}`,
            "-r",
            remote.name,
            "--build=never",
            "-cc",
            `core.cache:storage_path=${cwd}`,
          ],
          { cwd, timeout: 300000 },
        ),
      ),
    async contribute(pkg, ref) {
      const repo = "conan-io/conan-center-index";
      const blocked = {
        status: "blocked",
        channel: "conan-center-index",
        reason: "prepare-upstream-recipe-pull-request",
        upstream: repo,
      };
      if (
        !slug ||
        slug === repo ||
        !pkg.manifest.startsWith(`recipes/${pkg.name}/`)
      ) {
        return blocked;
      }
      const fork = await github.rest.request(`/repos/${slug}`);
      if (
        fork.parent?.full_name !== repo ||
        !input.contribution ||
        !/^[-\w./]+$/.test(input.contribution)
      ) {
        return blocked;
      }
      const branch = await github.rest.request(
        `/repos/${slug}/branches/${encodeURIComponent(input.contribution)}`,
      );
      const local = async (args) =>
        (await invoke("git", args, { cwd: root })).trim();
      if (
        !branch.commit?.sha ||
        (await local(["rev-parse", "HEAD"])) !== branch.commit.sha ||
        (await local(["status", "--porcelain"]))
      ) {
        return { ...blocked, reason: "unverified-checkout" };
      }
      const head = `${slug.split("/")[0]}:${input.contribution}`;
      const pulls = `/repos/${repo}/pulls`;
      const existing = await github.rest.request(
        `${pulls}?state=all&head=${encodeURIComponent(head)}`,
      );
      if (existing.length) {
        const merged = existing.find(
          (pr) => pr.merged_at && pr.head?.sha === branch.commit.sha,
        );
        if (merged) {
          return { merged: true, number: merged.number, upstream: repo };
        }
        return {
          ...blocked,
          reason: "contribution-submitted",
          number: existing[0].number,
        };
      }
      if (!binary(await io.create(pkg), ref)) {
        return { ...blocked, reason: "unverified-build" };
      }
      const current = await github.rest.request(
        `/repos/${slug}/branches/${encodeURIComponent(input.contribution)}`,
      );
      if (
        current.commit?.sha !== branch.commit.sha ||
        (await local(["status", "--porcelain", "--untracked-files=no"]))
      ) {
        return { ...blocked, reason: "branch-changed" };
      }
      const pr = await github.rest.request(pulls, {
        method: "POST",
        body: {
          head,
          base: fork.parent.default_branch,
          title: `Add ${ref}`,
          body: `Conan recipe for ${ref}`,
        },
      });
      return {
        ...blocked,
        reason: "contribution-submitted",
        number: pr.number,
      };
    },
  };
  try {
    return await publishRecipe(
      { ...input, version: process.env.PRM_CONAN_VERSION },
      io,
    );
  } catch (error) {
    return {
      status: "blocked",
      reason: [
        "access-denied",
        "rate-limited",
        "remote-changed",
        "test-package-required",
      ].includes(error.message)
        ? error.message
        : error.code === "ENOENT"
          ? "conan-or-test-package-missing"
          : "provider-unavailable",
    };
  }
}
