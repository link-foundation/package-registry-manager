import test from "node:test";
import assert from "node:assert/strict";
import { readPlan } from "../src/jfrog.mjs";
import { providerOperation } from "../src/provider-driver.mjs";
import { inspectRepository } from "../src/discovery.mjs";

// Run only in a dedicated trusted workflow against a disposable repository.
// The deploy test can create revisions. Never enable it in pull request jobs.
test(
  "live Artifactory exchange and exact deploy/consumer or licensed private audit",
  {
    skip: process.env.PRM_JFROG_LIVE !== "1",
  },
  async () => {
    const root = process.env.GITHUB_WORKSPACE,
      slug = process.env.GITHUB_REPOSITORY;
    const plan = await readPlan(root, slug);
    assert.equal(plan?.registry, "conan");
    const audit = plan.role === "audit";
    if (!audit) {
      assert.equal(plan.role, "deploy");
      assert.ok(plan.release.profiles.length);
    }
    const report = await providerOperation({
      operation: "setup",
      registry: "conan",
      root,
      slug,
      execute: true,
      noBrowser: true,
      environment: plan.environment,
      packages: (await inspectRepository(root)).packages,
      ...(audit ? { auditProvider: plan.auditProvider } : { publish: true }),
    });
    if (audit) {
      assert.equal(report.audit?.identity, "verified");
      assert.ok(["clean", "findings"].includes(report.audit.status));
      assert.equal(report.audit.coverage.complete, true);
    } else {
      const result = report.publication;
      assert.equal(result?.identity, "verified");
      assert.equal(result.deploy, "verified");
      assert.equal(result.consumer, "verified");
      assert.deepEqual(
        result.profiles.map((p) => p.name),
        plan.release.profiles.map((p) => p.name),
      );
      for (const p of result.profiles) {
        assert.equal(p.consumer, "verified");
        assert.match(p.target.pattern, /#[a-f0-9]+:[a-f0-9]+#[a-f0-9]+$/i);
      }
      assert.equal(result.automation, "verified");
    }
  },
);

test(
  "Conan 2 registers only the private URL and removes the isolated home even on failure",
  {
    skip: process.env.PRM_CONAN_LOCAL !== "1",
  },
  async () => {
    const { isolated, privateProvider, invoke } =
      await import("../src/conan-runtime.mjs");
    const { access, readFile } = await import("node:fs/promises");
    let home;
    await assert.rejects(
      isolated(async (cwd) => {
        home = cwd;
        const options = { cwd, env: { CONAN_HOME: cwd } };
        await privateProvider(cwd, "corp", "https://example.invalid");
        const data = JSON.parse(
          await readFile(`${cwd}/audit_providers.json`, "utf8"),
        );
        assert.equal(data.corp.token, undefined);
        await invoke("conan", ["remote", "disable", "*"], options);
        await invoke(
          "conan",
          [
            "remote",
            "add",
            "packages",
            "https://example.invalid/artifactory/api/conan/packages",
            "--index",
            "0",
          ],
          options,
        );
        const rows = JSON.parse(
          await invoke("conan", ["remote", "list", "-f", "json"], options),
        );
        assert.deepEqual(
          rows.filter((r) => r.enabled).map((r) => r.name),
          ["packages"],
        );
        throw new Error("deliberately interrupted");
      }),
      /deliberately interrupted/,
    );
    await assert.rejects(access(home), { code: "ENOENT" });
  },
);

test(
  "Conan 2 restores a checked archive and installs each profile with the newly created revision locked",
  { skip: process.env.PRM_CONAN_LOCAL !== "1", timeout: 60000 },
  async () => {
    const { isolated, invoke } = await import("../src/conan-runtime.mjs");
    const { profileArguments, resolveRelease } =
      await import("../src/conan-release.mjs");
    const { binary } = await import("../src/conan-remote.mjs");
    const { mkdir, readFile, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    await isolated(async (root) => {
      const writer = join(root, "writer");
      const recipe = join(root, "recipe");
      await mkdir(join(recipe, "test_package"), { recursive: true });
      const file = (name, body) => writeFile(join(root, name), body);
      await file(
        "recipe/conanfile.py",
        [
          "from conan import ConanFile",
          "class Probe(ConanFile):",
          '    name = "prmprobe"',
          '    version = "1.0"',
          '    settings = "os", "arch"',
          '    options = {"shared": [True, False]}',
          '    default_options = {"shared": True}',
          "    def validate(self):",
          "        assert not self.options.shared",
        ].join("\n"),
      );
      await file(
        "recipe/test_package/conanfile.py",
        [
          "from conan import ConanFile",
          "class ProbeTest(ConanFile):",
          "    def requirements(self):",
          "        self.requires(self.tested_reference_str)",
          "    def test(self):",
          "        pass",
        ].join("\n"),
      );
      await file("profile", "[settings]\nos=Linux\narch=x86_64\n");
      const original = JSON.stringify({
        version: "0.5",
        requires: [],
        build_requires: [],
        python_requires: [],
      });
      await file("conan.lock", original);
      const { profiles } = await resolveRelease(
        { root },
        {
          lockfile: "conan.lock",
          profiles: ["x86_64", "armv8"].map((arch) => ({
            name: arch,
            os: "Linux",
            arch,
            host: "profile",
            build: "profile",
            options: ["h:prmprobe/*:shared=False"],
          })),
        },
      );
      const run = (home, ...args) =>
        invoke("conan", args, { cwd: recipe, env: { CONAN_HOME: home } });
      const ref = "prmprobe/1.0";
      const ids = new Set();
      for (const profile of profiles) {
        const flags = profileArguments(profile, writer);
        const built = binary(
          JSON.parse(
            await run(
              writer,
              "create",
              ".",
              "--build=missing",
              "-nr",
              "-f",
              "json",
              ...flags.create,
            ),
          ),
          ref,
        );
        const archive = join(root, `${profile.name}.tgz`);
        await run(writer, "cache", "save", built.pattern, "--file", archive);
        const reader = join(root, profile.name);
        await run(reader, "cache", "restore", archive);
        await run(reader, "cache", "check-integrity", `${ref}:*`);
        const installed = binary(
          JSON.parse(
            await run(
              reader,
              "install",
              `--requires=${ref}#${built.revision}`,
              "-nr",
              "--build=never",
              "-f",
              "json",
              ...flags.install,
            ),
          ),
          ref,
        );
        assert.deepEqual(installed, built);
        ids.add(installed.id);
      }
      assert.equal(ids.size, 2);
      assert.equal(await readFile(join(root, "conan.lock"), "utf8"), original);
    });
  },
);
