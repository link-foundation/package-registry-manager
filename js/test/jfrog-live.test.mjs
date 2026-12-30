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
      const identity = ({ name, os, arch }) => ({ name, os, arch });
      assert.deepEqual(
        result.profiles.map(identity),
        plan.release.profiles.map(identity),
      );
      assert.equal(
        result.build_info,
        plan.release.buildInfo ? "linked" : "not-requested",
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
    const { mkdir, readFile, realpath, writeFile } =
      await import("node:fs/promises");
    const { dirname, join } = await import("node:path");
    await isolated(async (root) => {
      const writer = join(root, "writer");
      const checkout = join(root, "recipes");
      const recipe = join(checkout, "probe");
      await mkdir(join(recipe, "test_package"), { recursive: true });
      const file = (name, body) => writeFile(join(root, name), body);
      await file(
        "recipes/probe/conanfile.py",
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
        "recipes/probe/test_package/conanfile.py",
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
      const git = async (...args) =>
        (await invoke("git", args, { cwd: checkout })).trim();
      const repository = "linksplatform/conan-center-index";
      await git("init", "-q");
      await git(
        "remote",
        "add",
        "origin",
        `https://github.com/${repository}.git`,
      );
      await git("add", "probe");
      await git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "Pin recipe",
      );
      const external = {
        repository,
        sha: await git("rev-parse", "HEAD"),
        checkout: "recipes",
        recipe: "probe/conanfile.py",
        name: "prmprobe",
        version: "1.0",
      };
      const release = {
        external,
        lockfile: "conan.lock",
        profiles: ["x86_64", "armv8"].map((arch) => ({
          name: arch,
          os: "Linux",
          arch,
          host: "profile",
          build: "profile",
          options: ["h:prmprobe/*:shared=False"],
        })),
      };
      await assert.rejects(
        resolveRelease(
          { root },
          { ...release, external: { ...external, sha: "0".repeat(40) } },
        ),
        /unverified-checkout/,
      );
      const { profiles, packages } = await resolveRelease({ root }, release);
      assert.equal(
        packages[0].manifest,
        await realpath(join(recipe, "conanfile.py")),
      );
      const run = (home, ...args) =>
        invoke("conan", args, {
          cwd: dirname(packages[0].manifest),
          env: { CONAN_HOME: home },
        });
      const ref = `${packages[0].name}/${packages[0].version}`;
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
      await file("recipes/probe/conanfile.py", "# modified");
      await assert.rejects(
        resolveRelease({ root }, release),
        /unverified-checkout/,
      );
    });
  },
);
