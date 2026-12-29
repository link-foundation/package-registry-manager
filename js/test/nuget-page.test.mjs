import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import nugetPage from "../src/nuget-page.mjs";

const expected = {
  username: "profile",
  package_owner: "Org",
  organization: "org",
  repository: "library",
  owner_id: "12",
  repository_id: "34",
  workflow: "ci.yml",
  package_ids: ["Org.Library"],
  operations: ["package:pushversion"],
};
function page(username, policies = [], { stage = true, labels = [] } = {}) {
  const values = {};
  const observable = (field, value) => {
    values[field] = value;
    return (next) => {
      if (next !== undefined) {
        values[field] = next;
      }
      return values[field];
    };
  };
  const draft = {
    PackageOwners: [{ Owner: "Org", CanPushExisting: true }],
    gitHub: {},
    Valid: () => true,
    CreateOrEdit: () => {
      values.created = true;
    },
  };
  for (const field of [
    "PackageOwner",
    "SelectedProvider",
    "PendingPolicyName",
    "PushScopeChecked",
    "PushScope",
    "UnlistScopeChecked",
    "StageScopeChecked",
    "ScopeSubjectsInput",
    "PendingCreateOrEdit",
  ]) {
    draft[field] = observable(field, false);
  }
  for (const field of [
    "PendingRepositoryOwner",
    "PendingRepository",
    "PendingWorkflowFile",
    "PendingEnvironment",
  ]) {
    draft.gitHub[field] = observable(field, "");
  }
  if (!stage) {
    delete draft.StageScopeChecked;
  }
  const model = {
    Policies: () => policies,
    NewPolicy: () => draft,
    Error: () => null,
  };
  const context = {
    document: {
      body: {},
      querySelectorAll: () =>
        labels.map(([value, label, binding = ""]) => ({
          value,
          closest: () => ({ querySelector: () => ({ textContent: label }) }),
          getAttribute: () => binding,
        })),
      querySelector: () => (username ? { textContent: username } : null),
    },
    ko: { dataFor: () => model },
  };
  return {
    context,
    run: (create = false) =>
      vm.runInNewContext(
        `(${nugetPage})(${JSON.stringify(expected)},${create})`,
        context,
      ),
    values,
  };
}
test("NuGet official page adapter creates only exact owner, packages and operation", () => {
  const { run, values } = page("profile");
  assert.equal(run().ready, true);
  assert.equal(run(true).submitted, true);
  assert.equal(values.PackageOwner.Owner, "Org");
  assert.equal(values.ScopeSubjectsInput, "Org.Library");
  assert.equal(values.PushScope, "package:pushversion");
  assert.equal(values.UnlistScopeChecked, false);
  assert.equal(values.StageScopeChecked, false);
  assert.equal(
    page("wrong").run(true).error,
    "wrong authenticated NuGet profile",
  );
});
test("NuGet page adapter discovers equivalent policy and refuses duplicate creation", () => {
  const policy = {
    PublisherName: () => "GitHubActions",
    Key: () => 1,
    Owner: () => "Org",
    PolicySubjects: () => expected.package_ids,
    PolicyScopes: () => expected.operations,
    IsOwnerValid: () => true,
    gitHub: Object.fromEntries(
      Object.entries({
        RepositoryOwner: "org",
        RepositoryOwnerId: 12,
        Repository: "library",
        RepositoryId: 34,
        WorkflowFile: "ci.yml",
        Environment: "",
        IsPermanentlyEnabled: false,
        EnabledDaysLeft: 3,
      }).map(([key, value]) => [key, () => value]),
    ),
  };
  const { run, values } = page("profile", [policy]);
  assert.equal(run().policies[0].activation, "temporarily-active");
  assert.match(run(true).error, /duplicate creation refused/);
  assert.equal(values.created, undefined);
});
test("NuGet browser adapter is identical in both ports", () => {
  assert.equal(
    readFileSync(new URL("../src/nuget-page.mjs", import.meta.url), "utf8"),
    readFileSync(
      new URL("../../rust/src/nuget-page.mjs", import.meta.url),
      "utf8",
    ),
  );
});

test("current Gallery without staging still submits exactly one push scope", () => {
  const { run, values } = page("profile", [], { stage: false });
  assert.equal(run(true).submitted, true);
  assert.equal(values.PushScope, "package:pushversion");
  assert.equal(values.UnlistScopeChecked, false);
  assert.equal(values.ScopeSubjectsInput, "Org.Library");
});
test("persisted labels normalize from server controls, independent of pending edits", () => {
  const saved = {
    PublisherName: () => "GitHubActions",
    PolicyScopes: () => ["Push only new package versions"],
    PendingPolicyScopes: () => ["package:push", "package:unlist"],
    PushScope: () => "package:push",
    gitHub: {},
  };
  const labels = [["package:pushversion", "Push only new package versions"]];
  assert.deepEqual(
    Array.from(
      page("profile", [saved], { labels }).run().policies[0].operations,
    ),
    ["package:pushversion"],
  );
  saved.PolicyScopes = () => ["Publier les nouvelles versions", "Retirer"];
  labels.push(
    ["package:pushversion", "Publier les nouvelles versions"],
    ["on", "Retirer", "checked: UnlistScopeChecked"],
  );
  assert.deepEqual(
    Array.from(
      page("profile", [saved], { labels }).run().policies[0].operations,
    ),
    ["package:pushversion", "package:unlist"],
  );
  saved.PolicyScopes = () => ["unknown label"];
  assert.match(
    page("profile", [saved], { labels }).run().policies[0].operations[0],
    /^unresolved:/,
  );
});

test("discovery intersects Gallery account grants with public owners and never writes", async () => {
  const { context, values } = page("profile");
  const inspect = () =>
    vm.runInNewContext(
      `(${nugetPage})({suggest:true,package_ids:["Org.Library"]})`,
      context,
    );
  context.location = { origin: "https://login.microsoftonline.com" };
  assert.equal(inspect().username, null);
  context.location.origin = "https://www.nuget.org";
  assert.equal((await inspect()).suggestion, null);
  context.fetch = async (url) => ({
    ok: url === "/packages/Org.Library",
    text: async () => "",
  });
  context.DOMParser = class {
    parseFromString() {
      return {
        querySelectorAll: () => [{ getAttribute: () => "/profiles/Org" }],
      };
    }
  };
  const { suggestion } = await inspect();
  assert.equal(suggestion.package_owner, "Org");
  assert.equal(suggestion.username, "profile");
  assert.equal(suggestion.package_ids.join(), "Org.Library");
  context.ko
    .dataFor()
    .NewPolicy()
    .PackageOwners.push({ Owner: "Team", CanPushExisting: true });
  context.DOMParser = class {
    parseFromString() {
      return {
        querySelectorAll: () =>
          ["Org", "Team"].map((owner) => ({
            getAttribute: () => `/profiles/${owner}`,
          })),
      };
    }
  };
  context.fetch = async (url) => ({
    ok: url === "/packages/Org.Library/1.2.3",
    text: async () => "",
  });
  const ambiguous = await vm.runInNewContext(
    `(${nugetPage})({suggest:true,version:"1.2.3",package_ids:["Org.Library"]})`,
    context,
  );
  assert.equal(ambiguous.suggestion, null);
  assert.deepEqual(Array.from(ambiguous.eligible_owners), ["Org", "Team"]);
  assert.equal(values.created, undefined);
});
