import assert from "node:assert/strict";
import { test } from "node:test";
import { centralFixture as fixture } from "./central-fixture.mjs";
import { centralRecovery } from "../src/central-recovery.mjs";

test("trace both consumers past dispatch, Go and page one without leaking logs", async () => {
  const input = fixture();
  const plan = await centralRecovery(input);
  assert.deepEqual(
    plan.map((p) => [p.run_id, p.attempt, p.job_id, p.cause]),
    [
      [7, 3, 101, "shared-pair"],
      [7, 3, 102, "invalid-token"],
    ],
  );
  assert.ok(
    plan.every((p) => p.status === "replace-pair" && p.signing === "preserve"),
  );
  assert.ok(!JSON.stringify(plan).includes("NEVER_PRINT"));
  assert.ok(input.reads.some((p) => p.includes("page=2")));
});
test("published artifacts, changed inputs, different secrets and newer pairs cannot trigger recovery", async () => {
  for (const [options, status] of [
    [{ published: "acme/lib" }, "published"],
    [{ changed: ["java/src/X.java"] }, "new-push-required"],
    [{ changed: [".github/workflows/release.yml"] }, "new-push-required"],
    [{ different: true }, "unknown"],
    [{ rotated: true }, "pair-changed"],
  ]) {
    const plan = await centralRecovery(fixture(options));
    assert.equal(plan[0].status, status, JSON.stringify(plan));
  }
});

test("both packaged status drivers separate current CI from Central push evidence", async () => {
  for (const { providerOperation } of [
    await import("../src/provider-driver.mjs"),
    await import("../../rust/src/provider-driver.mjs"),
  ]) {
    const input = fixture();
    const report = await providerOperation(
      {
        operation: "status",
        health: true,
        loadYaml: async () => ({ parse: input.parse }),
        slug: input.slug,
        fetch: input.fetch,
        report: { packages: structuredClone(input.packages), releases: [] },
      },
      input.github,
    );
    assert.equal(report.ci_health.checks[0].run_id, 9);
    assert.equal(report.ci_health.central_recovery[0].run_id, 7);
    assert.match(
      report.packages[0].action,
      /PRM_REPLACE_CENTRAL_PAIR=acme\/lib/,
    );
    assert.doesNotMatch(JSON.stringify(report), /NEVER_PRINT/);
  }
});

test("recheck selected artifacts and attempts before allowing a repair", async () => {
  const { centralSelection } = await import("../src/central-recovery.mjs");
  const input = {
    ...fixture(),
    coordinate: "io.github.acme:lib",
    names: ["CENTRAL_USERNAME", "CENTRAL_TOKEN"],
  };
  const previous = await centralSelection(input, input.github, input.parse);
  assert.equal(previous.status, "eligible");
  const fresh = await centralSelection(
    { ...input, previous, fetch: fixture({ published: "acme/lib" }).fetch },
    input.github,
    input.parse,
  );
  assert.deepEqual(fresh.jobs, [102]);
  input.github.runs.get = async () => ({ run_attempt: 4 });
  assert.equal(
    (await centralSelection({ ...input, previous }, input.github, input.parse))
      .status,
    "unknown",
  );
});

test("recovery requires Portal confirmation for every selected group", async () => {
  const { centralSelection } = await import("../src/central-recovery.mjs");
  const input = {
    ...fixture(),
    names: ["CENTRAL_USERNAME", "CENTRAL_TOKEN"],
    ownership: {
      namespace: "io.github.acme",
      verified_groups: ["io.github.acme"],
    },
  };
  assert.equal(
    (await centralSelection(input, input.github, input.parse)).status,
    "unknown",
  );
});

test("POM comments cannot join fragments into a matching artifact ID", async () => {
  const input = fixture();
  const request = input.github.rest.request;
  input.github.rest.request = async (path) => {
    const result = await request(path);
    if (path.includes("/contents/java/pom.xml")) {
      const xml = Buffer.from(result.content, "base64").toString();
      result.content = Buffer.from(
        xml.replace("lib", "l<!-- ignored -->ib"),
      ).toString("base64");
    }
    return result;
  };
  assert.equal((await centralRecovery(input))[0].status, "unknown");
});

test("queued checks on a new attempt take precedence over carried-over failures", async () => {
  const input = fixture();
  const run = await input.github.runs.get();
  input.github.runs.list = async () => [
    {
      ...run,
      run_attempt: 4,
      status: "in_progress",
      conclusion: null,
      check_suite_id: 42,
    },
  ];
  const read = input.github.rest.request;
  input.github.rest.request = async (url) => {
    if (url.includes("/check-suites/42/check-runs")) {
      assert.match(url, /status=queued/);
      return {
        check_runs: ["java", "kotlin"].map((lang, i) => ({
          name: `release / ${lang} / publishToMavenCentral`,
          status: "queued",
          id: 201 + i,
        })),
      };
    }
    return read(url);
  };
  const plans = await centralRecovery(input);
  assert.deepEqual(
    plans.map((p) => [p.status, p.job_id]),
    [
      ["queued", 201],
      ["queued", 202],
    ],
  );
  assert.equal(
    plans[0].attempt_url,
    "https://github.com/acme/lib/actions/runs/7/attempts/4",
  );
  assert.ok(plans.every((p) => !p.cause && !p.action));
});
