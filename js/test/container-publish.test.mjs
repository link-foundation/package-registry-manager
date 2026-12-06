import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildPlans } from "../src/plan.mjs";
import {
  containerStep,
  dockerCredential,
  runContainerPublish,
} from "../src/container-publish.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const pkg = {
  registry: "docker-hub",
  name: "acme/app",
  manifest: "images/Dockerfile",
  publishable: true,
};

test("container plans prefer local Docker Hub and ephemeral GHCR authentication", () => {
  assert.equal(
    containerStep(pkg, { dockerAvailable: true }).container_path,
    "local",
  );
  assert.equal(
    containerStep(pkg, { dockerAvailable: false }).container_path,
    "web",
  );
  assert.equal(
    containerStep({ ...pkg, registry: "ghcr" }, { dockerAvailable: true })
      .container_path,
    "oidc",
  );
  const [plan] = buildPlans(
    {
      repository: {},
      packages: [
        { ...pkg, exists_on_registry: true, trusted_publishing: true },
      ],
    },
    [],
    { container: { dockerAvailable: true } },
  );
  assert.equal(plan.steps[0].id, "publish-container");
  assert.throws(
    () =>
      buildPlans({ repository: {}, packages: [pkg] }, [], {
        ref: "feature",
        container: { dockerAvailable: true },
      }),
    /Check out --ref/,
  );
  assert.equal(
    buildPlans({ repository: {}, packages: [pkg] }, [], {
      workflow: "publish.yml",
    })[0].package.workflow,
    "publish.yml",
  );
  assert.doesNotThrow(() =>
    containerStep({ ...pkg, name: "acme/my__app--server" }),
  );
  assert.equal(containerStep(pkg, { path: "oidc" }).container_path, "oidc");
  assert.match(
    containerStep(pkg, { path: "oidc" }).description,
    /Docker Hub has no OIDC connection configured/,
  );
  const oidcPackage = {
    ...pkg,
    trusted_publishing: true,
    publishing_policy: "oidc-with-token-fallback",
  };
  assert.equal(
    containerStep(oidcPackage, { dockerAvailable: false }).container_path,
    "oidc",
  );
  assert.match(
    containerStep(oidcPackage, { dockerAvailable: false }).description,
    /Docker Hub supports OIDC connections/,
  );
  assert.throws(() => containerStep(pkg, { tag: "--evil" }), /tag/);
  assert.throws(
    () => containerStep({ ...pkg, name: "acme/app;echo secret" }),
    /image/,
  );
});

test("local publishing logs commands, uses stdin, and compares remote digests for every tag", async () => {
  const calls = [];
  const lines = [];
  const step = containerStep(pkg, {
    dockerAvailable: true,
    tag: "1.2.3",
    latest: true,
  });
  const session = {
    plan: { package: pkg, registry: pkg.registry },
    options: {
      repository: ".",
      yes: true,
      env: {
        DOCKERHUB_USERNAME: "private-login-id",
        DOCKERHUB_TOKEN: "private-value",
      },
      containerRun: async (program, args, options) => {
        calls.push({ program, args, options });
        return {
          code: 0,
          stdout:
            args[0] === "push"
              ? `digest: ${digest}\n`
              : args[0] === "buildx"
                ? digest
                : args[0] === "login"
                  ? "private-login-id private-value\n"
                  : "private-value\n",
          stderr: "",
        };
      },
    },
    log: (line) => lines.push(line),
  };
  await runContainerPublish(session, step);
  assert.deepEqual(
    calls.map((call) => call.args[0]),
    ["info", "login", "build", "push", "buildx", "tag", "push", "buildx"],
  );
  const login = calls.find((call) => call.args[0] === "login");
  assert.equal(login.options.input, "private-value\n");
  assert.equal(login.args[3], "private-login-id");
  assert.ok(login.args.includes("--password-stdin"));
  assert.ok(!JSON.stringify(login.args).includes("private-value"));
  assert.ok(!lines.join("\n").includes("private-value"));
  assert.ok(!lines.join("\n").includes("private-login-id"));
  assert.ok(lines.join("\n").includes('"--username" "[redacted]"'));
  assert.equal(session.outcome.status, "published");
  assert.equal(session.outcome.digest, digest);
  assert.deepEqual(calls.find((call) => call.args[0] === "build").args, [
    "build",
    "--file",
    "images/Dockerfile",
    "--tag",
    "docker.io/acme/app:1.2.3",
    ".",
  ]);
});

for (const failure of [
  "login",
  "build",
  "push",
  "digest",
  "missing-digest",
  "latest-digest",
]) {
  test(`local publishing stops on ${failure} failure without hiding it behind a browser fallback`, async () => {
    const calls = [];
    const session = {
      plan: { package: pkg, registry: pkg.registry },
      options: {
        repository: ".",
        yes: true,
        env: { DOCKERHUB_USERNAME: "alice", DOCKERHUB_TOKEN: "private-value" },
        containerRun: async (_program, args, options) => {
          calls.push(args);
          options?.output?.("private-");
          options?.output?.("value");
          return {
            code: args[0] === failure ? 1 : 0,
            stdout:
              args[0] === "push"
                ? failure === "missing-digest"
                  ? ""
                  : `digest: ${digest}`
                : args[0] === "buildx"
                  ? failure === "digest" ||
                    (failure === "latest-digest" && args[3].endsWith(":latest"))
                    ? `sha256:${"b".repeat(64)}`
                    : digest
                  : "",
            stderr: "",
          };
        },
      },
      log: (line) => assert.ok(!line.includes("private-value")),
      browser: () => assert.fail("publication failures must be reported"),
    };
    await assert.rejects(
      runContainerPublish(
        session,
        containerStep(pkg, { path: "local", tag: "1.0", latest: true }),
      ),
      /failed|status|digest/,
    );
    assert.equal(session.outcome, undefined);
    if (["login", "build"].includes(failure)) {
      assert.ok(!calls.some((args) => args[0] === "push"));
    }
  });
}

for (const fallback of [
  "missing-cli",
  "daemon",
  "declined",
  "no-credential",
  "explicit-web",
]) {
  test(`browser fallback records a reusable flow for ${fallback}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "prm-container-flow-"));
    try {
      const browser = [];
      const calls = [];
      const session = {
        plan: { package: pkg, registry: pkg.registry, repository: {} },
        options: {
          repository: root,
          env: { DOCKER_CONFIG: root },
          containerRun: async (_program, args) => {
            calls.push(args);
            if (fallback === "missing-cli") {
              throw new Error("ENOENT");
            }
            return { code: fallback === "daemon" ? 1 : 0 };
          },
        },
        prompt: async () => (fallback === "declined" ? "n" : "y"),
        log: () => {},
        browser: async (step) => browser.push(step),
      };
      await runContainerPublish(
        session,
        containerStep(pkg, {
          path: fallback === "explicit-web" ? "web" : "local",
        }),
      );
      assert.deepEqual(
        browser.map((step) => step.id),
        ["sign-in", "create-repository", "verify-repository"],
      );
      assert.ok(browser[0].url.startsWith("https://hub.docker.com/"));
      const record = JSON.parse(await readFile(session.outcome.flow, "utf8"));
      assert.ok(record.steps.every((step) => step.completed));
      assert.equal(record.tag, "latest");
      assert.equal(session.outcome.status, "incomplete");
      assert.ok(
        !calls.some((args) => ["login", "build", "push"].includes(args[0])),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("GHCR never reads a persistent local credential or provisions a PAT", async () => {
  assert.equal(
    await dockerCredential("ghcr", {
      env: { GITHUB_TOKEN: "a-pat", GITHUB_ACTOR: "alice" },
    }),
    null,
  );
  assert.deepEqual(
    await dockerCredential("ghcr", {
      env: {
        GITHUB_ACTIONS: "true",
        GITHUB_TOKEN: "job-token",
        GITHUB_ACTOR: "alice",
      },
    }),
    { username: "alice", secret: "job-token" },
  );
  const [legacy] = buildPlans({ repository: {}, packages: [pkg] }, [], {
    manual: true,
  });
  assert.ok(legacy.steps.some((step) => step.id === "manage-registry-token"));
});

test("credential helpers and inline Docker auth are read without exposing secrets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-docker-test-"));
  try {
    const config = path.join(root, "config.json");
    await writeFile(
      config,
      JSON.stringify({
        auths: {
          "https://index.docker.io/v1/": {
            auth: Buffer.from("alice:stored-secret").toString("base64"),
          },
        },
      }),
    );
    assert.deepEqual(
      await dockerCredential("docker-hub", { env: { DOCKER_CONFIG: root } }),
      { username: "alice", secret: "stored-secret" },
    );
    await writeFile(config, JSON.stringify({ credsStore: "test" }));
    const result = await dockerCredential("docker-hub", {
      env: { DOCKER_CONFIG: root },
      containerRun: async (program, args, options) => {
        assert.equal(program, "docker-credential-test");
        assert.deepEqual(args, ["get"]);
        assert.equal(options.input, "https://index.docker.io/v1/\n");
        return {
          code: 0,
          stdout: JSON.stringify({
            Username: "alice",
            Secret: "helper-secret",
          }),
        };
      },
    });
    assert.equal(result.secret, "helper-secret");
    assert.equal(
      await readFile(config, "utf8"),
      JSON.stringify({ credsStore: "test" }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "real Docker subprocesses use the helper and redact streaming output",
  {
    skip:
      process.platform === "win32"
        ? "Unix executable fixture; mocked cases cover Windows"
        : false,
  },
  async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "prm-container-process-"),
    );
    try {
      const bin = path.join(root, "bin");
      await mkdir(bin);
      const source = await readFile(
        new URL(
          "../../tests/fixtures/fake-tools/container-tool.cjs",
          import.meta.url,
        ),
        "utf8",
      );
      for (const tool of ["docker", "docker-credential-test"]) {
        const file = path.join(bin, tool);
        await writeFile(file, `#!${process.execPath}\n${source}`);
        await chmod(file, 0o755);
      }
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({ credsStore: "test" }),
      );
      const lines = [];
      const session = {
        plan: { package: pkg, registry: pkg.registry },
        options: {
          repository: root,
          yes: true,
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            DOCKER_CONFIG: root,
            FAKE_STATE: root,
            DOCKERHUB_USERNAME: "",
            DOCKERHUB_TOKEN: "",
          },
        },
        log: (line) => lines.push(line),
      };
      await runContainerPublish(
        session,
        containerStep(pkg, { path: "local", tag: "1.2.3", latest: true }),
      );
      assert.equal(session.outcome.status, "published");
      assert.ok(lines.join("").includes("Login Succeeded"));
      assert.ok(!lines.join("").includes("stored-container-secret"));
      assert.ok(lines.join("").includes("[redacted]"));
      const calls = (await readFile(path.join(root, "container.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert.equal(calls.filter((entry) => entry.args[0] === "push").length, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
