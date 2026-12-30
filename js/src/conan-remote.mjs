import {
  api,
  artifactory,
  readPlan,
  permission,
  selectServer,
  trust,
} from "./jfrog.mjs";
import {
  activeUploads,
  uploadIdentity,
  publicationProof,
  exchange,
} from "./jfrog-runtime.mjs";
import {
  profileArguments,
  publishMatrix,
  resolveRelease,
} from "./conan-release.mjs";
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

export async function verifyBuildInfo(read, project, info, results) {
  const { name, number } = info;
  if (
    typeof name !== "string" ||
    !safeName.test(name) ||
    !(typeof number === "string" || Number.isSafeInteger(number)) ||
    !safeName.test(number)
  ) {
    return "unsupported";
  }
  let doc;
  try {
    doc = await read(
      `/artifactory/api/build/${name}/${number}?project=${project}`,
    );
  } catch {
    return "unavailable";
  }
  const build = doc?.buildInfo;
  return build?.name === name &&
    build.number === String(number) &&
    Array.isArray(build.modules) &&
    results.length &&
    results.every(({ target }) =>
      build.modules.some(
        (m) =>
          m?.id === target.pattern &&
          (m.type === undefined || m.type === "conan"),
      ),
    )
    ? "linked"
    : "unverified";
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
  if (
    typeof pkg.name !== "string" ||
    !safeName.test(pkg.name) ||
    !pkg.version ||
    !safeName.test(pkg.version)
  ) {
    return blocked("exact-version-required");
  }
  const ref = `${pkg.name}/${pkg.version}`;
  if (!execute) {
    return {
      status: "planned",
      profiles: input.profiles?.map(({ name, os, arch }) => ({
        name,
        os,
        arch,
      })),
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
  return publishMatrix(input, io, remote, pkg, ref, binary, presence);
}

const credentials = ["CONAN_LOGIN_USERNAME", "CONAN_PASSWORD"];
export async function remoteRuntime(input, github, load) {
  const plan = await readPlan(input.root, input.slug);
  if (!plan) {
    return runRemote(input, github, load);
  }
  trust(plan);
  if (
    plan.registry !== "conan" ||
    plan.role !== "deploy" ||
    input.contribution ||
    input.configure ||
    !/^[-\w.]+$/.test(plan.remote ?? "")
  ) {
    return { status: "blocked", reason: "deploy-plan-required" };
  }
  const release = await resolveRelease(input, plan.release);
  if (!input.execute) {
    return publishRecipe(release, {});
  }
  return isolated(async (home) => {
    const credentials = await exchange(plan);
    return runRemote({ ...release, remote: plan.remote }, github, load, {
      home,
      plan,
      ...credentials,
    });
  });
}

async function runRemote(input, github, load, runtime) {
  const command = (args, options) =>
    invoke("conan", [...args, "-cc", "core:non_interactive=True"], {
      ...options,
      env: {
        ...(runtime
          ? { CONAN_HOME: runtime.home }
          : process.env.CONAN_HOME
            ? { CONAN_HOME: path.resolve(process.env.CONAN_HOME) }
            : {}),
        ...options?.env,
      },
    });
  const json = async (args, options) =>
    JSON.parse(await command([...args, "--format=json"], options));

  const { root, slug, environment } = input;
  const scope = { repo: slug, ...(environment ? { environment } : {}) };
  const secrets = runtime
    ? { CONAN_LOGIN_USERNAME: runtime.actor, CONAN_PASSWORD: runtime.token }
    : Object.fromEntries(credentials.map((k) => [k, process.env[k]]));
  let configured, actor;
  const native = async () => json(["remote", "list"]);
  const io = {
    async resolve(pkg) {
      if (runtime) {
        const url = `${runtime.plan.url}/artifactory/api/conan/${input.remote}`;
        await command(["remote", "disable", "*"]);
        await command(["remote", "add", input.remote, url, "--index", "0"]);
        if (!input.profiles) {
          await command(["profile", "detect"]);
        }
        return destination(await native(), input.remote, url);
      }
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
    async create(pkg, profile) {
      const cwd = path.resolve(root, path.dirname(pkg.manifest));
      if (
        !(await stat(path.join(cwd, "test_package", "conanfile.py"))).isFile()
      ) {
        throw new Error("test-package-required");
      }
      const args = [
        "create",
        ".",
        "--build=missing",
        ...profileArguments(profile, runtime?.home).create,
        ...(runtime ? ["-r", input.remote, `--version=${pkg.version}`] : []),
      ];
      if (input.contribution) {
        args.push(`--name=${pkg.name}`, `--version=${pkg.version}`);
      }
      return json(args, { cwd, timeout: 900000 });
    },
    list: (remote, ref) => json(["list", `${ref}#*:*#*`, "-r", remote.name]),
    async permission(remote, target) {
      const endpoint = artifactory(remote.url);
      if (!endpoint) {
        return "write-permission-unknown";
      }
      const password =
        actor === secrets.CONAN_LOGIN_USERNAME
          ? secrets.CONAN_PASSWORD
          : undefined;
      const server = password
        ? null
        : await selectServer(undefined, endpoint.url);
      if (server && (server.status || server.user !== actor)) {
        return "write-permission-unknown";
      }
      return permission(
        api(endpoint.url, { server, actor, password, token: runtime?.token }),
        endpoint.repository,
        actor,
        target,
        runtime,
      );
    },
    async buildInfo(remote, info, results) {
      return runtime
        ? verifyBuildInfo(
            api(runtime.plan.url, { token: runtime.token }),
            runtime.plan.project,
            info,
            results,
          )
        : "unsupported";
    },
    async reconcile(pkg, remote, targets) {
      const workflows =
        input.uploads?.map((w) => w.workflow) ??
        pkg.distribution?.workflows?.map((w) => w.workflow) ??
        [];
      const uncertain = {
        status: input.configure ? "blocked" : "unknown",
        action:
          "Review active upload job, authentication, exact endpoint and trusted run.",
      };
      if (!slug || !workflows.length) {
        return uncertain;
      }
      let rows;
      try {
        rows = await activeUploads(
          github,
          slug,
          workflows,
          (await load("yaml")).parse,
        );
      } catch {
        return uncertain;
      }
      if (!rows.length || rows.some((r) => r.environment !== environment)) {
        return uncertain;
      }
      const modes = rows.map((row) =>
        uploadIdentity(row, remote, {
          CONAN_REMOTE_URL:
            configured ?? (input.configure ? remote.url : undefined),
        }),
      );
      if (
        runtime &&
        rows.some((row) => {
          const exchange = row.uploads[0]?.auth?.exchange;
          return (
            row.workflow !== runtime.plan.workflow ||
            row.job !== runtime.plan.job ||
            row.tip !== process.env.GITHUB_SHA ||
            `refs/heads/${row.branch}` !== runtime.plan.ref ||
            exchange?.provider !== runtime.plan.provider ||
            exchange.audience !== runtime.plan.audience
          );
        })
      ) {
        return uncertain;
      }
      if (modes.every((m) => m === "oidc")) {
        const proofs = [];
        for (const row of rows) {
          const proof = await publicationProof(
            github,
            slug,
            row,
            targets,
          ).catch(() => null);
          if (proof) {
            proofs.push(proof);
          }
        }
        return {
          mode: "oidc",
          status: proofs.length === rows.length ? "verified" : "configured",
          proofs,
        };
      }
      if (runtime || !modes.every((m) => m === "token")) {
        return uncertain;
      }
      const names = credentials;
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
        rows.some((r) => r.uploads[0].url === "vars.CONAN_REMOTE_URL");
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
    install: (remote, target, profile) =>
      isolated((cwd) =>
        json(
          [
            "install",
            `--requires=${target.ref}#${target.revision}`,
            "-r",
            remote.name,
            "--build=never",
            ...profileArguments(profile, runtime?.home).install,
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
