import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { bootstrapNames } from "../src/bootstrap-recovery.mjs";
import { githubPages } from "../src/github-pages.mjs";
import { distributionEvidence } from "../src/distribution-evidence.mjs";
import { publishingPolicy } from "../src/publishing-state.mjs";
import { checksScript } from "../src/script-references.mjs";
import nugetPage from "../src/nuget-page.mjs";
import { selectAccount } from "../src/account-choice.mjs";
import { convertNugetStep } from "../src/nuget-migration.mjs";

test("bootstrap evidence binds both package and workflow", () => {
  const log =
    "Publish git-hosting-sync manually once, then configure npm trusted publishing for test.yml";
  const plan = {
    registry: "npm",
    package: { name: "git-hosting-sync" },
    trusted_publisher: { workflow: "test.yml" },
  };
  assert.deepEqual(bootstrapNames(log, plan), ["git-hosting-sync"]);
  for (const other of ["test.yml", "git-hosting-sync"]) {
    assert.deepEqual(bootstrapNames(log.replace(other, "other"), plan), []);
  }
});
test("script subcommands and conditional PyPI credentials", () => {
  for (const arg of [
    "test",
    "preflight",
    "pack",
    "verify",
    "dry-run",
    "nuget",
    "pypi",
    "publish",
  ]) {
    assert.equal(
      checksScript(
        `node shared.js ${arg}`,
        "shared.js",
        "process.argv",
        "pypi",
      ),
      !["publish", "pypi"].includes(arg),
    );
  }
  const action = "uses: pypa/gh-action-pypi-publish@release/v1";
  assert.equal(
    publishingPolicy(
      [action, "password: ${{ secrets.PYPI_API_TOKEN }}"],
      "pypi",
      true,
    ),
    "token-if-nonempty-otherwise-oidc",
  );
  assert.equal(publishingPolicy([action], "pypi", true), "oidc-only");
});
test("106 attempt jobs, repeated ID, adaptive recovery and failed continuation", async () => {
  const jobs = Array.from({ length: 106 }, (_, id) => ({ id }));
  const first = { total_count: 106, jobs: jobs.slice(0, 100) };
  const cache = new Map();
  const request = async (url) =>
    url.includes("page=2") ? { total_count: 106, jobs: jobs.slice(99) } : first;
  assert.deepEqual(
    await githubPages(request, "attempts/3/jobs", "jobs", cache),
    jobs,
  );
  assert.deepEqual(
    await githubPages(assert.fail, "attempts/3/jobs", "jobs", cache),
    jobs,
  );
  await assert.rejects(
    githubPages(async (url) => {
      if (url.includes("page=2")) {
        throw Error("denied");
      }
      return first;
    }, "jobs"),
    /denied/,
  );
  assert.deepEqual(
    await githubPages(async (url) => {
      const q = new URL(`https://example.org/${url}`).searchParams;
      if (q.get("per_page") !== "10") {
        throw Error("502");
      }
      const start = (Number(q.get("page") ?? 1) - 1) * 10;
      return { total_count: 106, jobs: jobs.slice(start, start + 10) };
    }, "jobs"),
    jobs,
  );
});
test("verified distribution and green fallback stay separate from publication", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "prm-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".github/workflows"), { recursive: true });
  await writeFile(
    path.join(root, ".github/workflows/cpp.yml"),
    'TAG="cpp_${PACKAGE_VERSION}"\necho "asset=links-$PACKAGE_VERSION.tar.gz"\ngh release upload "$TAG" "$ASSET.sha256"',
  );
  const archive = "links-1.tar.gz",
    hash = "a".repeat(64);
  const item = {
    workflow: "js.yml",
    publishable: true,
    registry: "cmake",
    version: "1",
    workflow_callees: ["js.yml -> cpp.yml -> publishRelease"],
  };
  const release = {
    workflow: item.workflow,
    run: { head_sha: "abc" },
    jobs: [{ name: "publish_python", id: 6, conclusion: "success" }],
  };
  let reads = 0;
  const result = await distributionEvidence(
    root,
    "org/repo",
    [
      item,
      { ...item },
      {
        ...item,
        registry: "pypi",
        workflow_jobs: ["publish_python"],
        release_evidence: {},
      },
    ],
    [release],
    async (_, args) => {
      reads++;
      if (args[1].endsWith("/logs")) {
        return "OIDC request rejected: HTTP 422; codes=invalid-publisher fallback";
      }
      if (args[1].includes("/commits/")) {
        return JSON.stringify({ sha: "abc" });
      }
      if (args[1].endsWith("/5")) {
        return `${hash}  ${archive}`;
      }
      return JSON.stringify({
        tag_name: "cpp_1",
        target_commitish: "abc",
        assets: [
          { name: archive, digest: `sha256:${hash}` },
          { name: `${archive}.sha256`, id: 5 },
        ].map((a) => ({ ...a, size: 80, state: "uploaded" })),
      });
    },
  );
  assert.equal(reads, 4);
  assert.equal(result[0].github_distribution.state, "verified");
  assert.match(result[2].action, /422 invalid-publisher, fallback attempted/);
});
test("Microsoft rejection is distinct from MFA, lookalikes and throttling", () => {
  const read = (status, innerText, origin = "https://login.live.com") =>
    runInNewContext(`(${nugetPage})({})`, {
      location: { origin },
      document: {
        body: { innerText },
        readyState: "complete",
        querySelector: () => null,
      },
      performance: { getEntriesByType: () => [{ responseStatus: status }] },
    });
  const message = "Try a different device or authentication method";
  assert.equal(read(400, message).rejected, true);
  assert.equal(read(200, "Approve sign-in request").mfa, true);
  assert.equal(
    read(400, message, "https://login.live.com.example").rejected,
    undefined,
  );
  assert.match(read(429, message).error, /throttled/);
});
test("private chooser supports arbitrary numbers and fails closed on unavailable state", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "prm-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = process.env.PRM_STATE_DIR;
  t.after(() => {
    if (original === undefined) {
      delete process.env.PRM_STATE_DIR;
    } else {
      process.env.PRM_STATE_DIR = original;
    }
  });
  process.env.PRM_STATE_DIR = root;
  const choose = (n) =>
    selectAccount(
      Array.from({ length: n }, (_, i) => ({
        credential: String(i),
        login: "masked",
      })),
      "nuget",
      "profile",
      [],
    );
  assert.equal(choose(0), undefined);
  assert.equal(choose(1).credential, "0");
  for (const count of [2, 3, 64]) {
    assert.throws(
      () => choose(count),
      (e) =>
        new Set(e.selection.choices.map((x) => x.reference)).size === count,
    );
  }
  let reference;
  assert.throws(
    () => choose(2),
    (e) => {
      reference = e.selection.choices[1].reference;
      return true;
    },
  );
  const directory = path.join(root, "choices"),
    file = path.join(directory, reference);
  const record = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...record, expires: 0 }));
  process.env.PRM_SIGN_IN_CHOICE = reference;
  try {
    assert.throws(
      () => choose(2),
      (e) => e.selection.reason === "stale or unavailable",
    );
  } finally {
    delete process.env.PRM_SIGN_IN_CHOICE;
  }
  if (process.platform !== "win32") {
    await chmod(directory, 0o500);
    try {
      assert.throws(
        () => choose(2),
        (e) => e.selection.error === "storage_unavailable",
      );
    } finally {
      await chmod(directory, 0o700);
    }
  }
  process.env.PRM_STATE_DIR = path.join(root, "file");
  await writeFile(process.env.PRM_STATE_DIR, "");
  assert.throws(
    () => choose(3),
    (e) => e.selection.error === "storage_unavailable",
  );
});
test("captured guarded NuGet push retains duplicate protection and rejects extra commands", () => {
  const step = [
    "- name: Upload",
    "  env:",
    "    NUGET_API_KEY: ${{ secrets.NUGET_API_KEY }}",
    "  run: |",
    '    if ! OUT=$(dotnet nuget push packages/*.nupkg --api-key "$NUGET_API_KEY" --source https://api.nuget.org/v3/index.json --skip-duplicate 2>&1); then',
    '      echo "$OUT"',
    "      exit 1",
    "    fi",
  ];
  const changed = convertNugetStep(step, [{ name: "Widget" }], 1).join("\n");
  assert.match(changed, /NuGet\/login@/);
  assert.ok(changed.includes(step[4]));
  assert.throws(() =>
    convertNugetStep([...step, "    eval arbitrary"], [{ name: "Widget" }], 1),
  );
});
test("both CLIs use the same evidence and browser scripts", async () => {
  for (const file of [
    "distribution-evidence.mjs",
    "github-pages.mjs",
    "bin-check.mjs",
    "publisher-readback-dom.js",
    "authenticator-dom.js",
    "nuget-page.mjs",
    "account-choice.mjs",
    "native-capabilities-dom.js",
    "provider-outcome.js",
  ]) {
    assert.equal(
      await readFile(new URL(`../src/${file}`, import.meta.url), "utf8"),
      await readFile(
        new URL(`../../rust/src/${file}`, import.meta.url),
        "utf8",
      ),
    );
  }
});
test("native references exclude cross-device actions and respect cancellation and stale selections", async () => {
  const { resumeNativeAccount } =
    await import("../src/native-capabilities.mjs");
  const accounts = [
    { reference: "qr", eligible: true, method: "cross-device" },
  ];
  let complete = false;
  const provider = {
    accounts: () => ({ complete, accounts }),
    resume: (_, ref) => ref === "approved",
  };
  const resume = (signal) =>
    resumeNativeAccount(provider, "https://login.live.com", "nuget", signal);
  assert.equal(await resume(), "unknown");
  complete = true;
  assert.equal(await resume(), "absent");
  accounts.push({ reference: "approved", eligible: true });
  assert.equal(await resume(), "selected");
  await assert.rejects(resume(AbortSignal.abort()), /abort/i);
  accounts[1].reference = "expired";
  await assert.rejects(resume(), /stale/);
});
test("Microsoft resumes only a unique approved identity on an interactive page", () => {
  let clicks = 0;
  const tile = {
    innerText: "selected@example.test",
    getClientRects: () => [{}],
    hasAttribute: () => false,
    setAttribute: () => {},
    click: () => clicks++,
  };
  function read(tiles, status = 200, innerText = "Pick an account") {
    runInNewContext(`(${nugetPage})({},false,"selected@example.test")`, {
      location: { origin: "https://login.microsoftonline.com" },
      document: {
        body: { innerText },
        querySelectorAll: () => tiles,
        querySelector: () => null,
      },
      performance: { getEntriesByType: () => [{ responseStatus: status }] },
    });
  }
  read([tile, tile]);
  read([tile], 503);
  read([tile], 200, "Approve sign-in request");
  read([tile], 200, "Stay signed in?");
  assert.equal(clicks, 0);
  read([{ ...tile, innerText: "other@example.test" }, tile]);
  assert.equal(clicks, 1);
});
test("gh-manager adapter preserves job attempt and scoped page cache", async () => {
  const { githubServices } = await import("../src/github.mjs");
  const cache = new Map(),
    requests = [];
  const github = githubServices({
    token: "mock",
    rest: {
      request: async (path) => {
        requests.push(path);
        return { jobs: [{ id: 1 }], total_count: 1 };
      },
    },
  });
  for (let i = 0; i < 2; i++) {
    assert.equal(
      (
        await github.runs.jobs({ owner: "org", name: "repo" }, 42, {
          attempt: 3,
          cache,
        })
      ).length,
      1,
    );
  }
  assert.deepEqual(requests, [
    "/repos/org/repo/actions/runs/42/attempts/3/jobs?per_page=100",
  ]);
});
test("extension borrows exact settings target and never closes or focuses it", async (t) => {
  const { connectAutomation } = await import("../src/automation.mjs");
  const extensionDirectory = await mkdtemp(
    path.join(tmpdir(), "prm-extension-"),
  );
  t.after(() => rm(extensionDirectory, { force: true, recursive: true }));
  const url = "https://central.sonatype.com/publishing/namespaces";
  const relay = {
    tabs: () => [{ tabId: 7, url }],
    newTab: assert.fail,
    close: () => {},
    session: (id) => {
      assert.equal(id, 7);
      return { send: assert.fail, detach: async () => {} };
    },
  };
  for (const passive of [true, false]) {
    const page = await connectAutomation(
      { browser: { attach: { mode: "extension" } }, passive },
      { extensionDirectory, attachViaExtension: () => relay },
    );
    await page.goto(url);
    assert.equal(page.url(), url);
    await page.close();
  }
  assert.match(
    await readFile(path.join(extensionDirectory, "relay-handler.js"), "utf8"),
    /active: false/,
  );
});
test("provider-backed credential reads are origin scoped and distinguish denied, throttled and rejected sessions", async () => {
  const { default: guard } = await import("../src/provider-outcome.js");
  const check = (
    origin,
    status,
    innerText = "Try a different device or authentication method",
  ) =>
    runInNewContext(
      `(${guard})("https://dev.azure.com/settings",()=>({returned:true}))`,
      {
        URL,
        location: { origin },
        performance: { getEntriesByType: () => [{ responseStatus: status }] },
        document: {
          body: { innerText },
          readyState: "complete",
          querySelector: () => null,
        },
      },
    );
  for (const origin of [
    "https://github.com",
    "https://login.microsoftonline.com",
    "https://accounts.google.com",
  ]) {
    assert.equal(check(origin, 400).rejected, true);
    assert.equal(check(origin, 429).throttled, true);
    assert.equal(check(origin, 200, "Request denied").cancelled, true);
    assert.equal(check(origin, 200).returned, undefined);
  }
  assert.equal(check("https://dev.azure.com", 200).returned, true);
  assert.equal(check("https://dev.azure.com.example", 200).returned, undefined);
});

test("native chooser resumes the exact handle despite identical labels and reordered providers", async (t) => {
  const { resumeNativeAccount } =
    await import("../src/native-capabilities.mjs");
  const root = await mkdtemp(path.join(tmpdir(), "prm-native-"));
  const original = process.env.PRM_STATE_DIR;
  process.env.PRM_STATE_DIR = root;
  t.after(async () => {
    if (original === undefined) {
      delete process.env.PRM_STATE_DIR;
    } else {
      process.env.PRM_STATE_DIR = original;
    }
    delete process.env.PRM_SIGN_IN_CHOICE;
    await rm(root, { recursive: true, force: true });
  });
  for (const [size, browser, registry, domain] of [
    [2, "firefox", "pypi", "pypi.org"],
    [3, "chrome", "nuget", "login.microsoft.com"],
    [64, "edge", "npm", "www.npmjs.com"],
  ]) {
    const accounts = Array.from({ length: size }, (_, i) => ({
      eligible: true,
      reference: `opaque-${i}`,
      browser,
      maskedLabel: "a***b",
    }));
    const provider = {
      accounts: () => ({ accounts }),
      resume: (_, ref) => ref === "opaque-1",
    };
    const run = () =>
      resumeNativeAccount(provider, `https://${domain}`, registry);
    await assert.rejects(run(), (e) => {
      assert.equal(e.selection.choices.length, size);
      assert.ok(!JSON.stringify(e.selection).includes("opaque-"));
      process.env.PRM_SIGN_IN_CHOICE = e.selection.choices[1].reference;
      return true;
    });
    accounts.reverse();
    assert.equal(await run(), "selected");
    accounts.pop();
    await assert.rejects(
      run(),
      (e) => e.selection.reason === "stale or unavailable",
    );
    delete process.env.PRM_SIGN_IN_CHOICE;
  }
});

test("Central recovery requires both the exact JAR and the declared release at the retry commit", async (t) => {
  const { runCentralPackagistStep } =
    await import("../src/central-packagist-steps.mjs");
  const root = await mkdtemp(path.join(tmpdir(), "prm-central-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, ".github/workflows");
  await mkdir(directory, { recursive: true });
  for (const language of ["java", "kotlin"]) {
    const file = `publish-${language}.yml`;
    await writeFile(
      path.join(directory, file),
      `TAG="${language}_\${PACKAGE_VERSION}"\ngh release create "$TAG"`,
    );
    let jar = 404,
      sha = "old";
    const check = () =>
      runCentralPackagistStep(
        {
          log: () => {},
          stepResults: [
            {
              step: "ensure-central-credential-pair",
              retry: { jobs: [1], head_sha: "head" },
            },
          ],
          plan: {
            repository: { github_owner: "org", github_repository: "repo" },
            package: {
              manifest: `${language}/pom.xml`,
              workflow_callees: [`release.yml -> ${file} -> publish`],
            },
          },
          options: {
            repository: root,
            fetch: async (url) => ({
              status: url.endsWith("a-1.jar") ? jar : 200,
            }),
            github: {
              rest: {
                request: async (url) =>
                  url.includes("/commits/")
                    ? { sha }
                    : { tag_name: `${language}_1`, draft: false },
              },
            },
          },
        },
        {
          id: "verify-central-publication",
          coordinates: { group: "g", artifact: "a", version: "1" },
        },
      );
    assert.equal((await check()).status, "partial");
    jar = 200;
    assert.equal((await check()).status, "unverified");
    sha = "head";
    assert.equal((await check()).status, "verified");
  }
});
