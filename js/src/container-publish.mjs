import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DIGEST = /sha256:[a-f0-9]{64}/;
const HUB_KEYS = [
  "https://index.docker.io/v1/",
  "docker.io",
  "index.docker.io",
  "https://index.docker.io/v1",
];

/** Execute an argv without a shell, with bounded output and optional secret stdin. */
export function containerRun(
  program,
  args,
  { cwd, env = process.env, input = "", output = () => {}, signal } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout = (stdout + data).slice(-65536);
      output(String(data));
    });
    child.stderr.on("data", (data) => {
      stderr = (stderr + data).slice(-65536);
      output(String(data));
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** Read-only daemon probe; missing executable and unreachable daemon both permit fallback. */
export async function probeDocker(options = {}) {
  if (options.verbose) {
    console.error("+ docker info --format {{.ServerVersion}}");
  }
  try {
    return (
      (
        await (options.containerRun ?? containerRun)(
          "docker",
          ["info", "--format", "{{.ServerVersion}}"],
          { ...options, signal: AbortSignal.timeout(15_000) },
        )
      ).code === 0
    );
  } catch {
    return false;
  }
}

/** Reusable, credential-free plan shared by text/JSON output and execution. */
export function containerStep(pkg, options = {}) {
  const requested = options.path ?? "auto";
  if (!["auto", "local", "web", "oidc"].includes(requested)) {
    throw new Error("--container-path must be auto, local, web, or oidc");
  }
  if (
    !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+$/.test(
      pkg.name,
    )
  ) {
    throw new Error("invalid container image name");
  }
  const tag = options.tag ?? pkg.version ?? "latest";
  if (!/^[\w][\w.-]{0,127}$/.test(tag)) {
    throw new Error("invalid container tag");
  }
  const selected =
    requested === "auto"
      ? pkg.registry === "ghcr"
        ? "oidc"
        : options.dockerAvailable
          ? "local"
          : (pkg.workflow_oidc ?? pkg.trusted_publishing) &&
              /^oidc/.test(pkg.publishing_policy ?? "")
            ? "oidc"
            : "web"
      : requested;
  const context = options.context ?? pkg.container_context ?? ".";
  if (
    !context ||
    context.startsWith("-") ||
    path.isAbsolute(context) ||
    context.split(/[\\/]/).includes("..")
  ) {
    throw new Error(
      "container context must be a repository-relative directory",
    );
  }
  const description =
    pkg.registry === "ghcr"
      ? "Prefer GitHub Actions docker/login-action with GITHUB_TOKEN and packages: write; never create a registry PAT."
      : /^oidc/.test(pkg.publishing_policy ?? "")
        ? "Docker Hub supports OIDC connections: docker/login-action exchanges the job identity when DOCKERHUB_OIDC_CONNECTIONID is set, and keeps a token only as fallback."
        : "Docker Hub has no OIDC connection configured; add DOCKERHUB_OIDC_CONNECTIONID or use a stored Docker credential or DOCKERHUB_TOKEN. Local unavailability or refusal uses the recorded browser flow.";
  return {
    id: "publish-container",
    kind: "api",
    title: `Publish container via ${selected}`,
    description: `Selected path: ${selected}. ${description}`,
    container_path: selected,
    container_tag: tag,
    container_context: context,
    container_latest: Boolean(options.latest && tag !== "latest"),
  };
}

/** Resolve Docker's native credential store; never read back GitHub secrets. */
export async function dockerCredential(registry, options = {}) {
  const env = options.env ?? process.env;
  if (registry === "ghcr") {
    return env.GITHUB_ACTIONS === "true" && env.GITHUB_TOKEN && env.GITHUB_ACTOR
      ? { username: env.GITHUB_ACTOR, secret: env.GITHUB_TOKEN }
      : null;
  }
  if (env.DOCKERHUB_TOKEN && env.DOCKERHUB_USERNAME) {
    return { username: env.DOCKERHUB_USERNAME, secret: env.DOCKERHUB_TOKEN };
  }
  let config;
  try {
    config = JSON.parse(
      await readFile(
        path.join(
          env.DOCKER_CONFIG ?? path.join(os.homedir(), ".docker"),
          "config.json",
        ),
        "utf8",
      ).catch((error) => {
        if (error.code === "ENOENT") {
          return "{}";
        }
        throw new Error("could not read Docker credential configuration");
      }),
    );
  } catch {
    throw new Error("invalid Docker credential configuration");
  }
  const key =
    HUB_KEYS.find((name) => config.credHelpers?.[name]) ??
    HUB_KEYS.find((name) => config.auths?.[name]) ??
    HUB_KEYS[0];
  const helper = config.credHelpers?.[key] ?? config.credsStore;
  if (helper) {
    if (!/^[a-zA-Z0-9._-]+$/.test(helper)) {
      throw new Error("invalid Docker credential helper");
    }
    const result = await (options.containerRun ?? containerRun)(
      `docker-credential-${helper}`,
      ["get"],
      { env, input: `${key}\n` },
    ).catch((error) => {
      if (error.code === "ENOENT") {
        return { code: 127 };
      }
      throw new Error("Docker credential helper failed");
    });
    if (result.code !== 0) {
      return null;
    }
    let credential;
    try {
      credential = JSON.parse(result.stdout);
    } catch {
      throw new Error("invalid Docker credential helper response");
    }
    return credential.Username && credential.Secret
      ? { username: credential.Username, secret: credential.Secret }
      : null;
  }
  const auth = config.auths?.[key]?.auth;
  if (!auth) {
    return null;
  }
  const decoded = Buffer.from(auth, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon > 0 && decoded.slice(colon + 1)
    ? { username: decoded.slice(0, colon), secret: decoded.slice(colon + 1) }
    : null;
}

/** Run the selected flow, keeping authentication failures distinct from unavailable Docker. */
export async function runContainerPublish(session, step) {
  const { options, plan } = session;
  const log = (line) => (session.log ?? console.log)(line);
  let selected = step.container_path;
  log(`Selected path for ${plan.package.name}: ${selected}`);
  if (selected === "local" && !(await probeDocker(options))) {
    log("Docker CLI/daemon unavailable; selected path: web");
    selected = "web";
  }
  if (
    selected === "local" &&
    !options.yes &&
    !/^y(?:es)?$/i.test(
      await session.prompt("Build and push this container locally? [y/N] "),
    )
  ) {
    log("Local publishing declined; selected path: web");
    selected = "web";
  }
  if (selected !== "local") {
    return browserFlow(session, step, selected);
  }
  const credential = await dockerCredential(plan.registry, options);
  if (!credential) {
    log("No usable stored credential; selected path: web");
    return browserFlow(session, step, "web");
  }
  const host = plan.registry === "ghcr" ? "ghcr.io" : "docker.io";
  const image = `${host}/${plan.package.name}`;
  const ref = `${image}:${step.container_tag}`;
  const clean = (text) =>
    String(text ?? "").replaceAll(credential.secret, "[redacted]");
  const run = async (args) => {
    log(`$ docker ${args.map((arg) => JSON.stringify(arg)).join(" ")}`);
    // Build/push output streams and only a bounded tail is retained.
    let pending = "";
    const output = (chunk, finish = false) => {
      pending += chunk;
      let index;
      while ((index = pending.indexOf(credential.secret)) !== -1) {
        log(`${pending.slice(0, index)}[redacted]`);
        pending = pending.slice(index + credential.secret.length);
      }
      const count = finish
        ? pending.length
        : Math.max(0, pending.length - credential.secret.length + 1);
      if (count) {
        log(pending.slice(0, count));
        pending = pending.slice(count);
      }
    };
    const result = await (options.containerRun ?? containerRun)(
      "docker",
      args,
      {
        cwd: options.repository,
        env: options.env,
        output,
      },
    );
    output("", true);
    if (options.containerRun) {
      log(clean(result.stdout) + clean(result.stderr));
    }
    if (result.code !== 0) {
      throw new Error(`docker ${args[0]} exited with status ${result.code}`);
    }
    return `${result.stdout}${result.stderr}`;
  };
  try {
    // Authentication arguments never enter the general command logger.
    log(
      `$ docker "login" ${JSON.stringify(host)} "--username" "[redacted]" "--password-stdin"`,
    );
    const login = await (options.containerRun ?? containerRun)(
      "docker",
      ["login", host, "--username", credential.username, "--password-stdin"],
      {
        cwd: options.repository,
        env: options.env,
        input: `${credential.secret}\n`,
      },
    );
    log(
      (clean(login.stdout) + clean(login.stderr)).replaceAll(
        credential.username,
        "[redacted]",
      ),
    );
    if (login.code !== 0) {
      throw new Error(`docker login exited with status ${login.code}`);
    }
    await run([
      "build",
      "--file",
      plan.package.manifest,
      "--tag",
      ref,
      step.container_context,
    ]);
    let digest;
    for (const target of [
      ref,
      ...(step.container_latest ? [`${image}:latest`] : []),
    ]) {
      if (target !== ref) {
        await run(["tag", ref, target]);
      }
      const pushed = (await run(["push", target])).match(
        /digest:\s*(sha256:[a-f0-9]{64})/,
      )?.[1];
      if (!pushed) {
        throw new Error(`docker push returned no digest for ${target}`);
      }
      const remote = (
        await run([
          "buildx",
          "imagetools",
          "inspect",
          target,
          "--format",
          "{{json .Manifest.Digest}}",
        ])
      ).match(DIGEST)?.[0];
      if (remote !== pushed || (digest && remote !== digest)) {
        throw new Error(`remote digest mismatch for ${target}`);
      }
      digest = remote;
    }
    session.outcome = { status: "published", digest, image: ref };
    log(`Published ${ref}; verified digest ${digest}`);
  } finally {
    credential.secret = "";
  }
}

async function browserFlow(session, step, selected) {
  const { plan, options } = session;
  const name = plan.package.name;
  const url =
    selected === "oidc"
      ? `https://github.com/${plan.repository.github_owner}/${plan.repository.github_repository}/actions`
      : plan.registry === "docker-hub"
        ? `https://hub.docker.com/r/${name}`
        : `https://github.com/${name.split("/")[0]}?tab=packages`;
  const steps =
    selected === "oidc"
      ? [
          {
            id: "workflow",
            url,
            description:
              plan.registry === "docker-hub"
                ? `Use ${plan.package.workflow ?? "a reviewed publishing workflow"}: permissions: id-token: write; docker/login-action version 4.5.0 or newer with username: $\{{ vars.DOCKERHUB_USERNAME }} and env DOCKERHUB_OIDC_CONNECTIONID: $\{{ vars.DOCKERHUB_OIDC_CONNECTIONID }}; keep DOCKERHUB_TOKEN only as fallback. Build and push ${name}:${step.container_tag}; inspect the resulting registry digest.`
                : `Use ${plan.package.workflow ?? "a reviewed publishing workflow"}: permissions: packages: write; docker/login-action with registry: ghcr.io, username: $\{{ github.actor }}, password: $\{{ secrets.GITHUB_TOKEN }}. Build and push ghcr.io/${name}:${step.container_tag}; inspect the resulting registry digest. GITHUB_TOKEN is job-scoped authentication, not an OIDC exchange.`,
          },
        ]
      : [
          {
            id: "sign-in",
            url:
              plan.registry === "docker-hub"
                ? "https://hub.docker.com/login"
                : "https://github.com/login",
            description: "Sign in using the existing browser sign-in flow.",
          },
          {
            id: "create-repository",
            url:
              plan.registry === "docker-hub"
                ? `https://hub.docker.com/repository/create?namespace=${encodeURIComponent(name.split("/")[0])}`
                : url,
            description: `Create ${name} if missing, or verify its namespace and visibility if it exists.`,
          },
          {
            id: "verify-repository",
            url,
            description: `Review the repository push instructions. Publish ${step.container_tag} from a Docker-capable machine or the release workflow, then verify the tag and digest in the registry UI. The web UI cannot build or upload an image itself.`,
          },
        ];
  const directory = path.join(
    options.repository,
    ".package-registry-manager",
    "container-flows",
  );
  await mkdir(directory, { recursive: true });
  const record = {
    schema_version: 1,
    registry: plan.registry,
    package: name,
    path: selected,
    tag: step.container_tag,
    steps,
  };
  const file = path.join(
    directory,
    `${plan.registry}-${name.replaceAll("/", "_")}.json`,
  );
  const save = () =>
    writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  await save();
  for (const item of steps) {
    (session.log ?? console.log)(item.description);
    await session.browser({ ...item, title: item.id, kind: "browser" });
    item.completed = true;
    await save();
  }
  session.incomplete ??= [];
  session.incomplete.push(
    "container publication digest has not been verified by the CLI",
  );
  session.outcome = { status: "incomplete", path: selected, flow: file };
  (session.log ?? console.log)(
    `Reusable flow: ${file}; publication is unverified`,
  );
}
