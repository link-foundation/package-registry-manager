import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildStatusReport, renderStatusText } from "../src/status.mjs";
import { buildPlans } from "../src/plan.mjs";
import {
  inspectManifestRepositories,
  compareRepositories,
  provenanceRepositories,
  publisherIdentities,
  publisherMatches,
} from "../src/repository-identity.mjs";
import { probePackage, probeRegistryState } from "../src/registry-state.mjs";
import {
  manifestRepositoryProposal,
  offerManifestRepository,
} from "../src/manifest-proposal.mjs";
import {
  runRepositoryRepair,
  PYPI_PUBLISHERS_SCRIPT,
} from "../src/repository-repair.mjs";

const fixture = JSON.parse(
  await readFile(
    new URL(
      "../../tests/fixtures/repository-transfer/inspection.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
// Transfer repair is safe only after the manifest has been corrected.
fixture.packages[0].repository_mismatches =
  fixture.packages[0].repository_mismatches.filter(
    ({ source }) => source !== "manifest",
  );
fixture.packages[0].configured_publishers = [
  { repository: "konard/disk-space-saviour" },
];
const evidence = JSON.parse(
  await readFile(
    new URL(
      "../../tests/fixtures/repository-transfer/evidence.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const old = "konard/disk-space-saviour";
const current = "link-foundation/disk-space-saviour";
const response = (body) => ({
  status: body ? 200 : 404,
  ok: Boolean(body),
  json: async () => body,
});

test("offline manifest inspection warns even with historical trusted publishing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-transfer-"));
  try {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify(evidence.manifest),
    );
    const inspection = structuredClone(fixture);
    inspection.repository.root = root;
    delete inspection.packages[0].repository_mismatches;
    await inspectManifestRepositories(inspection);
    assert.match(
      inspection.packages[0].warnings[0],
      /manifest still names konard/,
    );
    assert.deepEqual(buildPlans(inspection)[0].steps, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("online inspection follows the canonical redirect and reads npm provenance/config separately", async () => {
  const inspection = structuredClone(fixture);
  inspection.repository.github_owner = "konard";
  delete inspection.packages[0].repository_mismatches;
  const attestation = {
    attestations: [
      {
        bundle: {
          dsseEnvelope: {
            payload: Buffer.from(
              JSON.stringify(evidence.npm_statement),
            ).toString("base64"),
          },
        },
      },
    ],
  };
  const commands = [];
  const result = await probeRegistryState(inspection, {
    runIdentity: async (program, args) => {
      commands.push([program, ...args]);
      return program === "gh"
        ? current
        : JSON.stringify([evidence.publishers[0]]);
    },
    fetch: async (url) =>
      response(
        url.endsWith("/latest")
          ? {
              name: inspection.packages[0].name,
              version: "1.0.0",
              _npmUser: { trustedPublisher: {} },
              dist: {
                attestations: { url: "https://registry.test/attestations" },
              },
            }
          : attestation,
      ),
  });
  assert.equal(result.repository.github_owner, "link-foundation");
  assert.deepEqual(
    result.packages[0].repository_mismatches.map((finding) => finding.source),
    ["provenance", "trusted publisher"],
  );
  assert.equal(result.packages[0].publisher_settings_verified, false);
  assert.ok(
    commands.some((args) => args.includes("repos/konard/disk-space-saviour")),
  );
  assert.equal(buildPlans(result)[0].mode, "repair");
});

test("PyPI provenance names its publisher; unavailable configuration never means complete", async () => {
  assert.deepEqual(provenanceRepositories(evidence.pypi_provenance), [old]);
  const inspection = structuredClone(fixture);
  inspection.packages[0].registry = "pypi";
  delete inspection.packages[0].repository_mismatches;
  const result = await probeRegistryState(inspection, {
    runIdentity: async () => current,
    fetch: async (url) =>
      response(
        url.includes("/integrity/")
          ? evidence.pypi_provenance
          : {
              info: { name: "disk-space-saviour", version: "1" },
              releases: { 1: [] },
              urls: [{ filename: "tool.whl" }],
            },
      ),
  });
  assert.equal(result.packages[0].publisher_settings_verified, undefined);
  assert.equal(buildPlans(result)[0].mode, "repair");
});

test("crates.io uses latest-version provenance and reads configured publishers independently", async () => {
  const pkg = { registry: "crates-io", name: "tool" };
  const state = await probePackage(pkg, {
    cratesPublisherSettings: true,
    requestLimiter: async () => {},
    fetch: async (url) =>
      response(
        url.includes("github_configs?")
          ? {
              github_configs: [
                {
                  id: 1,
                  repository_owner: "konard",
                  repository_name: "disk-space-saviour",
                  workflow_filename: "release.yml",
                },
              ],
            }
          : {
              crate: { name: "tool", max_version: "2" },
              versions: [
                { num: "2", trustpub_data: null },
                { num: "1", trustpub_data: { repository: old } },
              ],
            },
      ),
  });
  assert.equal(state.trusted, false);
  assert.deepEqual(state.provenance_repositories, []);
  assert.equal(state.configured_publishers[0].repository, old);
});

test("only exact repository, workflow and environment matches count as the replacement", () => {
  const [plan] = buildPlans(fixture);
  const human = evidence.publishers
    .map(
      (publisher) =>
        `type: github\nid: ${publisher.id}\nrepository: ${publisher.repository}\nfile: ${publisher.file}\n`,
    )
    .join("\n");
  const publishers = publisherIdentities(human);
  assert.equal(publishers.length, 3);
  assert.equal(publisherMatches(publishers[0], plan.trusted_publisher), false);
  assert.equal(publisherMatches(publishers[1], plan.trusted_publisher), true);
  assert.equal(publisherMatches(publishers[2], plan.trusted_publisher), false);
  assert.equal(
    publisherMatches(
      { ...publishers[1], environment: "prod" },
      plan.trusted_publisher,
    ),
    false,
  );
  const pkg = {};
  compareRepositories(pkg, fixture.repository, {
    configured_publishers: [publishers[0]],
  });
  assert.match(pkg.warnings[0], /trusted publisher still names/);
});

function sessionWith(publishers) {
  let stored = structuredClone(publishers).map((entry) => ({
    permissions: ["createPackage"],
    ...entry,
  }));
  const commands = [];
  const plan = buildPlans(fixture)[0];
  plan.package.configured_publishers = publisherIdentities(stored);
  return {
    plan,
    options: { yes: true },
    conditions: new Set(),
    commands,
    capture: async ({ command }) => ({
      code: 0,
      stdout: command.args[0] === "whoami" ? "me" : '{"me":"read-write"}',
    }),
    runProcess: async (step) => {
      commands.push(step.command.args);
      if (step.command.args.includes("revoke")) {
        const id = step.command.args.at(-2);
        stored = stored.filter((publisher) => publisher.id !== id);
      }
      return { code: 0, stdout: JSON.stringify(stored) };
    },
  };
}

test("replacement verification failure preserves old trust and stops repair", async () => {
  const session = sessionWith([evidence.publishers[0]]);
  await assert.rejects(
    runRepositoryRepair(session, { id: "verify-repository-publisher" }),
    /old publishers were kept/,
  );
  await assert.rejects(
    runRepositoryRepair(session, { id: "remove-old-publisher" }),
    /verify the replacement/,
  );
  assert.ok(session.commands.every((args) => !args.includes("revoke")));
});

test("verified replacement precedes removal and other workflows of the current repository survive", async () => {
  const session = sessionWith(evidence.publishers);
  await runRepositoryRepair(session, { id: "verify-repository-publisher" });
  await runRepositoryRepair(session, { id: "remove-old-publisher" });
  const revoked = session.commands.filter((args) => args.includes("revoke"));
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].at(-2), "old-id");
  assert.ok(session.conditions.has("repository-publisher-verified"));
});

test("manifest repair preserves npm directory and Cargo/Python unrelated metadata", () => {
  const proposal = JSON.parse(
    manifestRepositoryProposal(
      JSON.stringify(evidence.manifest),
      "package.json",
      current,
    ),
  );
  assert.equal(proposal.repository.directory, "js");
  assert.equal(
    proposal.repository.url,
    `git+https://github.com/${current}.git`,
  );
  for (const [manifest, contents] of [
    [
      "Cargo.toml",
      `[package]\nname='tool'\nrepository='https://github.com/${old}'\n`,
    ],
    [
      "pyproject.toml",
      `[project.urls]\nSource='https://github.com/${old}'\nDocs='https://docs.test'\n`,
    ],
  ]) {
    const result = manifestRepositoryProposal(contents, manifest, current);
    assert.ok(result.includes(current));
    assert.equal(result.replace(current, old), contents);
  }
});

test("manifest mismatch blocks even bootstrap", () => {
  const inspection = structuredClone(fixture);
  inspection.packages[0].exists_on_registry = false;
  inspection.packages[0].repository_mismatches.push({
    source: "manifest",
    repository: old,
  });
  assert.deepEqual(buildPlans(inspection)[0].steps, []);
});

test("manifest PR uses an isolated worktree and pauses setup without editing the checkout", async () => {
  const calls = [];
  const contents = JSON.stringify(evidence.manifest);
  let checkout;
  const result = await offerManifestRepository(buildPlans(fixture)[0], {
    yes: true,
    run: async (program, args, cwd) => {
      calls.push([program, ...args]);
      if (args[0] === "remote") {
        return `https://github.com/${current}`;
      }
      if (args.includes(".full_name")) {
        return current;
      }
      if (args.includes(".default_branch")) {
        return "main";
      }
      if (args[0] === "show") {
        return contents;
      }
      if (args[0] === "worktree" && args[1] === "add") {
        checkout = args[4];
        await mkdir(checkout);
        await writeFile(path.join(checkout, "package.json"), contents);
      }
      if (args[0] === "commit") {
        assert.equal(
          JSON.parse(await readFile(path.join(cwd, "package.json"))).repository
            .directory,
          "js",
        );
      }
      if (args[0] === "pr") {
        return "https://github.com/link-foundation/disk-space-saviour/pull/99";
      }
      return "";
    },
  });
  assert.equal(result.status, "manifest-pr");
  assert.ok(calls.find((args) => args.includes("--draft")));
  assert.ok(calls.find((args) => args.includes("remove")));
  await assert.rejects(readFile(path.join(checkout, "package.json")), /ENOENT/);
});

test("PyPI settings reader has exact field extraction, shared with Rust", async () => {
  const rust = await readFile(
    new URL("../../rust/src/setup/repository_session.rs", import.meta.url),
    "utf8",
  );
  for (const checkout of [
    rust.replaceAll("\r\n", "\n"),
    rust.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"),
  ]) {
    assert.ok(
      checkout.replaceAll("\r\n", "\n").includes(PYPI_PUBLISHERS_SCRIPT),
    );
  }
  assert.doesNotThrow(() => new Function(`return ${PYPI_PUBLISHERS_SCRIPT}`));
});

test("inline Python URLs and issue URLs keep their paths in the proposal", () => {
  const text = `[project]\nurls = { Homepage = "https://github.com/${old}", Issues = "https://github.com/${old}/issues" }\n`;
  const result = manifestRepositoryProposal(text, "pyproject.toml", current);
  assert.equal(result, text.replaceAll(old, current));
});

test("release retry blocks stale metadata and requires a current corrected commit", async () => {
  for (const [historicalFixed, defaultFixed, expected] of [
    [false, false, "blocked"],
    [false, true, "blocked"],
    [true, true, "rerun"],
  ]) {
    const session = sessionWith([evidence.publishers[1]]);
    await runRepositoryRepair(session, { id: "verify-repository-publisher" });
    const sent = [];
    session.capture = async ({ command: { args } }) => ({
      code: 0,
      stdout:
        args[0] === "api"
          ? "main"
          : JSON.stringify(
              args[1] === "list"
                ? [
                    {
                      databaseId: 99,
                      conclusion: "failure",
                      headSha: "deadbeef",
                      headBranch: "main",
                      event: "push",
                    },
                  ]
                : { jobs: [{ name: "publish", conclusion: "failure" }] },
            ),
    });
    session.command = async (step) => sent.push(step.command.args);
    let reference;
    session.options.run = async (program, args) => {
      if (program === "gh") {
        return "main";
      }
      if (args[0] === "fetch") {
        reference = args.at(-1);
        return "";
      }
      if (args[0] === "show") {
        return JSON.stringify({
          repository: {
            url: `https://github.com/${(reference === "deadbeef" ? historicalFixed : defaultFixed) ? current : old}`,
          },
        });
      }
    };
    if (expected === "blocked") {
      await assert.rejects(
        runRepositoryRepair(session, { id: "rerun-release" }),
        /merge the manifest/,
      );
      assert.equal(sent.length, 0);
    } else {
      await runRepositoryRepair(session, { id: "rerun-release" });
      assert.equal(sent.length, 1);
      assert.equal(sent[0][expected === "rerun" ? 1 : 0], expected);
    }
  }
});

test("a transferred repository cannot be complete despite historical trusted publishing", () => {
  const [plan] = buildPlans(fixture);
  assert.equal(plan.mode, "repair");
  const ids = plan.steps.map((step) => step.id);
  for (const id of [
    "attach-trusted-publisher",
    "verify-repository-publisher",
    "remove-old-publisher",
    "rerun-release",
  ]) {
    assert.ok(ids.includes(id), id);
  }
  assert.ok(
    ids.indexOf("attach-trusted-publisher") <
      ids.indexOf("verify-repository-publisher"),
  );
  assert.ok(
    ids.indexOf("verify-repository-publisher") <
      ids.indexOf("remove-old-publisher"),
  );

  assert.ok(!ids.includes("first-publish"));
});

test("workflow overrides verify configured npm publishers across a batch (#127)", async () => {
  const inspection = structuredClone(fixture);
  const [pkg] = inspection.packages;
  delete pkg.repository_mismatches;
  pkg.workflow = null;
  inspection.packages.push({
    ...pkg,
    name: "token-first",
    workflow: "old.yml",
  });
  const result = await probeRegistryState(inspection, {
    runIdentity: async (program) =>
      program === "gh"
        ? current
        : `type: github\nid: new-id\nfile: release.yml\nrepository: ${current}\npermissions: publish, stage publish`,
    fetch: async (url) =>
      response({
        name: url.includes("token-first") ? "token-first" : pkg.name,
        version: pkg.version,
        _npmUser: url.includes("token-first") ? {} : { trustedPublisher: {} },
      }),
  });
  const options = { workflow: "release.yml" };
  for (const plan of buildPlans(result, ["npm"], options)) {
    assert.equal(plan.package.publisher_settings_verified, true);
    assert.equal(plan.package.workflow, options.workflow);
    assert.equal(plan.trusted_publisher.workflow, options.workflow);
    assert.equal(plan.mode, "complete");
    assert.deepEqual(plan.steps, []);
    assert.ok(
      !plan.package.warnings?.some((w) => w.includes("could not be verified")),
    );
  }
  assert.equal(result.packages[1].trusted_publishing, false);
  assert.equal(result.packages[0].workflow, null);
  for (const mismatch of [
    { workflow: "other.yml" },
    { ...options, publisherEnvironment: "production" },
  ]) {
    assert.equal(buildPlans(result, [], mismatch)[0].mode, "repair");
  }
  const direct = await probeRegistryState(inspection, {
    ...options,
    runIdentity: async (program) =>
      program === "gh"
        ? current
        : JSON.stringify({
            ...evidence.publishers[1],
            permissions: ["createPackage"],
          }),
    fetch: async () =>
      response({
        name: pkg.name,
        version: pkg.version,
        _npmUser: { trustedPublisher: {} },
      }),
  });
  assert.equal(direct.packages[0].publisher_settings_verified, true);
  assert.equal(buildPlans(direct)[0].mode, "complete");
  direct.packages[0].configured_publishers[0].environment = "production";
  const [plan] = buildPlans(direct, [], { publisherEnvironment: "production" });
  assert.equal(plan.mode, "complete");
  assert.equal(plan.package.environment, "production");
});

test("unknown npm settings preserve verified trust and foreign ownership blocks release", async () => {
  const input = structuredClone(fixture);
  const item = input.packages[0];
  delete item.repository_mismatches;
  delete item.configured_publishers;
  const result = await probeRegistryState(input, {
    runIdentity: async () => undefined,
    fetch: async () =>
      response({
        name: item.name,
        version: item.version,
        _npmUser: { trustedPublisher: {} },
      }),
  });
  assert.equal(result.packages[0].publisher_settings_verified, undefined);
  assert.equal(buildPlans(result)[0].mode, "complete");
  for (const fields of [{ name: "my-package" }]) {
    Object.assign(item, fields, { manifest_version_exists: false });
    const [plan] = buildPlans(input);
    assert.deepEqual(plan.steps, []);
    assert.match(plan.skipped_reason, /Rename the package/);
  }
});

test("configured crates publisher is independent of the latest token release", async () => {
  const input = structuredClone(fixture);
  input.packages[0].registry = "crates-io";
  delete input.packages[0].repository_mismatches;
  for (const settings of [
    [],
    [{ repository: current, workflow: "release.yml", environment: null }],
  ]) {
    const result = await probeRegistryState(input, {
      runIdentity: async () => undefined,
      requestLimiter: async () => {},
      readCratesPublishers: async () => settings,
      fetch: async () =>
        response({
          version: { crate: input.packages[0].name, num: "1.0.0" },
          crate: { name: input.packages[0].name, max_version: "1.0.0" },
          versions: [{ num: "1.0.0" }],
        }),
    });
    assert.equal(
      buildPlans(result)[0].mode,
      settings.length ? "complete" : "attach",
    );
    const status = renderStatusText(await buildStatusReport(result));
    assert.match(
      status,
      settings.length
        ? /configured, not yet exercised/
        : /requested publisher not configured/,
    );
    assert.doesNotMatch(status, /not verified/);
  }
});

test("repeat probes share registry, GitHub and npm trust reads while malformed output stays unknown", async () => {
  const input = structuredClone(fixture);
  delete input.packages[0].configured_publishers;
  delete input.packages[0].repository_mismatches;
  input.packages.push(structuredClone(input.packages[0]));
  const calls = [];
  const checked = await probeRegistryState(input, {
    fetch: async (url) => {
      calls.push(url);
      return response({
        name: input.packages[0].name,
        version: "1.0.0",
        _npmUser: { trustedPublisher: {} },
      });
    },
    runIdentity: async (program) => {
      calls.push(program);
      return program === "gh" ? current : "unavailable";
    },
  });
  assert.equal(new Set(calls).size, calls.length);
  assert.ok(calls.includes("npm"));
  assert.ok(buildPlans(checked).every((plan) => plan.mode === "complete"));
});

test(
  "npm EOTP uses setup's browser approval and a successful attach survives a new dry run",
  { skip: process.platform === "win32", timeout: 10000 },
  async (t) => {
    const { SetupSession } = await import("../src/setup.mjs");
    const { publisherSession } = await import("../src/publisher-session.mjs");
    const root = await mkdtemp(path.join(os.tmpdir(), "prm-npm-verify-"));
    const oldPath = process.env.PATH;
    t.after(async () => {
      process.env.PATH = oldPath;
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(
      path.join(root, "npm"),
      "#!/bin/sh\necho EOTP >&2\nexit 1\n",
      { mode: 0o700 },
    );
    await writeFile(path.join(root, "gh"), "#!/bin/sh\nexit 1\n", {
      mode: 0o700,
    });
    await writeFile(
      path.join(root, "npx"),
      `#!/usr/bin/env node
const fs=require("node:fs");
if(!process.stdout.isTTY || !process.argv.includes("list"))process.exit(1);
console.log("Authenticate your account at: https://www.npmjs.com/auth/cli/2");
let retries=100;
const handle=setInterval(()=>{
 if(!retries--)process.exit(1);
 if(fs.existsSync("approved")){
 clearInterval(handle);
 console.log("type: github\\nrepository: ${current}\\nfile: release.yml\\npermissions: publish");
 }
},20);
`,
      { mode: 0o700 },
    );
    process.env.PATH = root + path.delimiter + oldPath;
    t.mock.method(SetupSession.prototype, "open", async (url, automate) => {
      assert.equal(url, "https://www.npmjs.com/auth/cli/2");
      assert.equal(automate, true);
      await writeFile(path.join(root, "approved"), "ok");
    });
    const input = structuredClone(fixture);
    input.repository.root = root;
    const item = input.packages[0];
    delete item.repository_mismatches;
    delete item.configured_publishers;
    item.trusted_publishing = false;
    const options = {
      receiptDirectory: root,
      fetch: async () => response({ name: item.name, version: item.version }),
    };
    const session = publisherSession(
      { "verify-publishers": true, registry: ["npm"] },
      { channel: "chrome" },
    );
    t.after(() => session.close());
    const verified = await probeRegistryState(input, {
      ...options,
      ...session.options,
    });
    assert.equal(verified.packages[0].publisher_settings_verified, true);
    assert.equal(buildPlans(verified)[0].mode, "complete");
    assert.match(
      renderStatusText(await buildStatusReport(verified)),
      /configured, not yet exercised/,
    );
    assert.equal(
      buildPlans(await probeRegistryState(input, options))[0].mode,
      "complete",
    );
    await rm(path.join(root, `${encodeURIComponent(item.name)}.json`));
    const [plan] = buildPlans(structuredClone(input));
    assert.equal(plan.mode, "attach");
    await new SetupSession(plan, options).confirmTrustCreated(
      `Trust configuration created successfully\ntype: github\nrepository: ${current}\nfile: release.yml\npermissions: publish`,
    );
    assert.equal(plan.package.publisher_settings_verified, true);
    const fresh = await probeRegistryState(input, options);
    const rechecked = await probeRegistryState(input, {
      ...options,
      readNpmPublishers: () => assert.fail("should reuse a matching receipt"),
    });
    assert.equal(rechecked.packages[0].publisher_settings_verified, true);
    const other = await probeRegistryState(input, {
      ...options,
      publisherEnvironment: "other",
    });
    assert.equal(other.packages[0].publisher_settings_verified, undefined);
    assert.equal(buildPlans(fresh)[0].mode, "complete");
    const removed = await probeRegistryState(input, {
      ...options,
      runIdentity: async (program) =>
        program === "npm"
          ? "No trust configurations found for package"
          : undefined,
    });
    assert.equal(buildPlans(removed)[0].mode, "attach");
    assert.equal(
      buildPlans(await probeRegistryState(input, options))[0].mode,
      "attach",
    );
  },
);

test("repair cannot remove a publisher using a stage-only replacement", async () => {
  const session = sessionWith(
    evidence.publishers.map((entry) => ({
      ...entry,
      permissions: ["createStagedPackage"],
    })),
  );
  await assert.rejects(
    runRepositoryRepair(session, { id: "verify-repository-publisher" }),
    /old publishers were kept/,
  );
  assert.ok(!session.conditions.has("repository-publisher-verified"));
});

test("automatic transfer cleanup preserves unrelated publishers and stops on changed IDs", async () => {
  const extra = {
    ...evidence.publishers[0],
    repository: "acme/release-tools",
    id: "extra",
  };
  for (const changed of [false, true]) {
    const session = sessionWith([...evidence.publishers, extra]);
    const planned = session.plan.package.configured_publishers;
    if (changed) {
      planned[0].id = "different";
    }
    await runRepositoryRepair(session, { id: "verify-repository-publisher" });
    const cleanup = runRepositoryRepair(session, {
      id: "remove-old-publisher",
    });
    if (changed) {
      await assert.rejects(cleanup);
    } else {
      await cleanup;
    }
    assert.deepEqual(
      session.commands
        .filter((args) => args.includes("revoke"))
        .map((args) => args.at(-2)),
      changed ? [] : ["old-id"],
    );
  }
});

for (const registry of ["pypi", "crates-io"]) {
  test(`${registry} transfer cleanup preserves concurrent additions and checks the planned ID`, async () => {
    for (const changed of [false, true]) {
      const session = sessionWith(evidence.publishers);
      session.plan = structuredClone(session.plan);
      session.plan.registry = registry;
      session.plan.package.registry = registry;
      let rows = structuredClone(evidence.publishers);
      const removed = [];
      const page = {
        goto: async () => {},
        evaluate: async (script) => {
          if (script.includes('"DELETE"') || script.includes("publisher_id")) {
            const id = rows.find((row) => script.includes(row.id))?.id;
            removed.push(id);
            rows = rows.filter((row) => row.id !== id);
            return { status: 204 };
          }
          return registry === "pypi"
            ? rows
            : { status: 200, body: { github_configs: rows } };
        },
      };
      session.automatedPage = async () => page;
      session.automation = page;
      await runRepositoryRepair(session, { id: "verify-repository-publisher" });
      rows.push({
        ...rows[0],
        repository: "acme/release-tools",
        id: "another",
      });
      if (changed) {
        rows[0].id = "changed";
      }
      const cleanup = runRepositoryRepair(session, {
        id: "remove-old-publisher",
      });
      if (changed) {
        await assert.rejects(cleanup, /changed or ambiguous/);
      } else {
        await cleanup;
      }
      assert.deepEqual(removed, changed ? [] : ["old-id"]);
      assert.ok(rows.some((row) => row.id === "another"));
    }
  });
}

test("signed-out npm organization plans defer to effective account access before writes", async () => {
  const { requireNpmWrite } = await import("../src/npm-settings.mjs");
  const input = structuredClone(fixture);
  const item = input.packages[0];
  delete item.repository_mismatches;
  delete item.configured_publishers;
  item.registry_owners = ["maintainer"];
  item.trusted_publishing = false;
  const [plan] = buildPlans(input);
  assert.ok(plan.steps.some((step) => step.id === "sign-in"));
  for (const [user, permission, error] of [
    ["", "", /identity unknown/],
    ["denied", "read-only", /lacks write/],
    ["team", "read-write"],
    ["maintainer", "read-write"],
  ]) {
    const session = {
      plan,
      conditions: new Set(),
      capture: async ({ command }) => ({
        code: 0,
        stdout:
          command.args[0] === "whoami"
            ? user
            : JSON.stringify({ [user]: permission }),
      }),
    };
    if (error) {
      await assert.rejects(requireNpmWrite(session), error);
    } else {
      await requireNpmWrite(session);
    }
  }
});

test("only stored npm evidence verifies the approval, never the preview", async (t) => {
  const { SetupSession } = await import("../src/setup.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-readback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = structuredClone(fixture);
  const [plan] = buildPlans(input);
  const session = new SetupSession(plan, { receiptDirectory: root });
  const block = `type: github\nrepository: ${current}\nfile: release.yml\npermissions: publish`;
  const marker = "Trust configuration created successfully";
  plan.package.configured_publishers = [
    {
      repository: current,
      workflow: "release.yml",
      permissions: ["createStagedPackage"],
    },
  ];
  await assert.rejects(
    session.check({ id: "check-trust" }),
    /before replacing/,
  );
  await session.confirmTrustCreated(`${block}\n${marker}`);
  assert.ok(session.conditions.has("trust-missing"));
  await assert.rejects(
    session.confirmTrustCreated(
      `${marker}\n${block.replace("release.yml", "other.yml")}`,
    ),
    /differs/,
  );
  await session.confirmTrustCreated(`${marker}\n${block}, stage publish`);
  assert.deepEqual(plan.package.configured_publishers[0].permissions, [
    "createPackage",
    "createStagedPackage",
  ]);
});
