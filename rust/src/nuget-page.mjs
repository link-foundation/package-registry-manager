/* global document,Event */
/** Runs in the official NuGet Gallery page; never reads API keys or cookies. */
export default function nugetPage(
  expected,
  create = false,
  selectedAccount = "",
) {
  if (
    globalThis.location &&
    globalThis.location.origin !== "https://www.nuget.org"
  ) {
    const pending = { username: null, ready: false, policies: [] };
    if (
      ![
        "https://login.microsoft.com",
        "https://login.microsoftonline.com",
        "https://login.live.com",
      ].includes(globalThis.location.origin)
    ) {
      return pending;
    }
    const status =
      globalThis.performance?.getEntriesByType?.("navigation")[0]
        ?.responseStatus;
    const message = document.body?.innerText ?? "";
    if (status === 429 || /too many requests|try again later/i.test(message)) {
      return {
        ...pending,
        error: "Sign-in throttled. Wait before trying again.",
      };
    }
    if (
      status === 400 &&
      document.readyState === "complete" &&
      !document.querySelector("form,[role=alert]") &&
      /different device or (?:authentication|sign.in) method/i.test(message)
    ) {
      return {
        ...pending,
        error: "Sign-in rejected. Choose a different authentication method.",
        rejected: true,
      };
    }
    if (
      /approve sign.in request|verify your identity|enter (?:the )?code/i.test(
        message,
      )
    ) {
      return { ...pending, mfa: true };
    }
    if (/stay signed in/i.test(message)) {
      return { ...pending, persistence: true };
    }
    if (selectedAccount && !create && status === 200) {
      const tiles = [
        ...document.querySelectorAll(
          "[data-test-id=accountTile], [role=option]",
        ),
      ].filter(
        (tile) =>
          tile.getClientRects().length &&
          tile.innerText
            .split(/\s+/)
            .some(
              (word) => word.toLowerCase() === selectedAccount.toLowerCase(),
            ),
      );
      if (tiles.length === 1 && !tiles[0].hasAttribute("data-prm-selected")) {
        tiles[0].setAttribute("data-prm-selected", "1");
        tiles[0].click();
      } else if (!tiles.length) {
        const input = document.querySelector("input[name=loginfmt]");
        const next = document.querySelector(
          "input[type=submit],button[type=submit]",
        );
        if (
          input?.getClientRects().length &&
          !input.value &&
          next?.getClientRects().length &&
          !next.disabled &&
          /^next$/i.test(next.innerText || next.value) &&
          !document.querySelector(
            'input[type=password],input[autocomplete="one-time-code"]',
          ) &&
          !input.hasAttribute("data-prm-selected")
        ) {
          input.setAttribute("data-prm-selected", "1");
          input.value = selectedAccount;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          next.click();
        }
      }
    }
    return pending;
  }
  const username =
    document.querySelector("#account-dropdown b span")?.textContent.trim() ??
    null;
  const model = globalThis.ko?.dataFor(document.body);
  if (!model?.Policies) {
    return { username, policies: [], ready: false };
  }
  const read = (object, name) =>
    typeof object?.[name] === "function" ? object[name]() : object?.[name];
  // Scope labels and radio values are rendered by the same server formatter.
  // Normalize persisted labels through that mapping, never through mutable drafts.
  const scopeLabels = new Map();
  for (const input of document.querySelectorAll?.(
    'input[type="radio"], input[type="checkbox"]',
  ) ?? []) {
    const label = input
      .closest("label")
      ?.querySelector("span")
      ?.textContent.trim();
    const binding = input.getAttribute("data-bind") ?? "";
    const scope = input.value?.startsWith("package:")
      ? input.value
      : binding.includes("UnlistScopeChecked")
        ? "package:unlist"
        : binding.includes("StageScopeChecked")
          ? "package:stage"
          : null;
    if (label && scope) {
      scopeLabels.set(label, scope);
    }
  }
  const savedScopes = (policy) =>
    (read(policy, "PolicyScopes") ?? []).map((scope) =>
      scope.startsWith("package:")
        ? scope
        : (scopeLabels.get(scope) ?? `unresolved:${scope}`),
    );
  const policies = model
    .Policies()
    .filter((policy) => read(policy, "PublisherName") === "GitHubActions")
    // UsersController.TrustedPublishing sorts the server list by Created ascending.
    .map((policy, index) => ({
      id: read(policy, "Key"),
      evaluation_order: index,
      package_owner: read(policy, "Owner"),
      organization: read(policy.gitHub, "RepositoryOwner"),
      repository: read(policy.gitHub, "Repository"),
      owner_id: String(read(policy.gitHub, "RepositoryOwnerId") ?? ""),
      repository_id: String(read(policy.gitHub, "RepositoryId") ?? ""),
      workflow: read(policy.gitHub, "WorkflowFile"),
      environment: read(policy.gitHub, "Environment") ?? "",
      package_ids: read(policy, "PolicySubjects") ?? [],
      operations: savedScopes(policy),
      activation: !read(policy, "IsOwnerValid")
        ? "inactive"
        : read(policy.gitHub, "IsPermanentlyEnabled")
          ? "active"
          : read(policy.gitHub, "EnabledDaysLeft") > 0
            ? "temporarily-active"
            : "inactive",
    }));
  const result = {
    username,
    policies,
    ready: true,
    pending: [model.NewPolicy(), ...model.Policies()].some((policy) =>
      Boolean(read(policy, "PendingCreateOrEdit")),
    ),
    error: read(model, "Error") ?? null,
  };
  if (!create && username && expected?.suggest) {
    const id = expected.package_ids[0];
    const permitted = (read(model.NewPolicy(), "PackageOwners") ?? [])
      .filter((owner) => owner.CanPushExisting)
      .map((owner) => owner.Owner);
    // The signed-in account can manage several organizations. Intersect
    // its grants with the public owner list for this exact package.
    return (async () => {
      let owners = [];
      try {
        const response = await globalThis.fetch(
          `/packages/${encodeURIComponent(id)}${expected.version ? `/${encodeURIComponent(expected.version)}` : ""}`,
          { credentials: "omit", redirect: "error" },
        );
        if (response.ok) {
          const page = new globalThis.DOMParser().parseFromString(
            await response.text(),
            "text/html",
          );
          const links = page.querySelectorAll(
            ".owner-list a.username[href^='/profiles/']",
          );
          const names = Array.from(links, (a) =>
            decodeURIComponent(
              a.getAttribute("href").split("/")[2],
            ).toLowerCase(),
          );
          owners = permitted.filter((owner) =>
            names.includes(owner.toLowerCase()),
          );
        }
      } catch {
        /* Without ownership evidence, require explicit configuration. */
      }
      const suggestion =
        owners.length === 1
          ? {
              username,
              package_owner: owners[0],
              package_ids: [id],
              operations: ["package:pushversion"],
            }
          : null;
      return { ...result, suggestion, eligible_owners: [...new Set(owners)] };
    })();
  }
  if (!create) {
    return result;
  }
  if (username?.toLowerCase() !== expected.username.toLowerCase()) {
    return { ...result, error: "wrong authenticated NuGet profile" };
  }
  const matches = policies.filter(
    (policy) =>
      ["organization", "repository"].every(
        (field) =>
          String(policy[field] ?? "").toLowerCase() ===
          expected[field].toLowerCase(),
      ) &&
      ["workflow", "environment"].every(
        (field) =>
          String(policy[field] ?? "") === String(expected[field] ?? ""),
      ),
  );
  const existing =
    matches.find((policy) => policy.activation !== "inactive") ?? matches[0];
  if (
    existing &&
    (existing.package_owner?.toLowerCase() !==
      expected.package_owner.toLowerCase() ||
      ["owner_id", "repository_id"].some(
        (field) => existing[field] !== String(expected[field]),
      ))
  ) {
    return {
      ...result,
      error:
        "existing policy owner or immutable GitHub identity differs; duplicate creation refused",
    };
  }
  if (
    existing &&
    ["package_ids", "operations"].every(
      (field) =>
        JSON.stringify(
          [...existing[field]].map((s) => s.toLowerCase()).sort(),
        ) ===
        JSON.stringify([...expected[field]].map((s) => s.toLowerCase()).sort()),
    )
  ) {
    return {
      ...result,
      error: "equivalent existing policy; duplicate creation refused",
    };
  }
  const draft = existing
    ? model.Policies().find((policy) => read(policy, "Key") === existing.id)
    : model.NewPolicy();
  const owners = read(draft, "PackageOwners") ?? [];
  const owner = owners.find(
    (item) => item.Owner.toLowerCase() === expected.package_owner.toLowerCase(),
  );
  if (
    !owner ||
    expected.operations.length !== 1 ||
    !(expected.operations[0] === "package:push"
      ? owner.CanPushNew
      : owner.CanPushExisting)
  ) {
    return {
      ...result,
      error: "exact package owner or required operation is unavailable",
    };
  }
  if (!existing) {
    draft.PackageOwner(owner);
    draft.SelectedProvider("GitHubActions");
  }
  // Reset any unsaved identity edits to the persisted values when repairing scopes.
  for (const [field, value] of Object.entries({
    RepositoryOwner: existing
      ? read(draft.gitHub, "RepositoryOwner")
      : expected.organization,
    Repository: existing
      ? read(draft.gitHub, "Repository")
      : expected.repository,
    WorkflowFile: existing
      ? read(draft.gitHub, "WorkflowFile")
      : expected.workflow,
    Environment: existing
      ? (read(draft.gitHub, "Environment") ?? "")
      : (expected.environment ?? ""),
  })) {
    draft.gitHub[`Pending${field}`](value);
  }
  draft.PendingPolicyName(
    `prm-${expected.organization}-${expected.repository}-${expected.workflow}`,
  );
  draft.PushScopeChecked(true);
  draft.PushScope(expected.operations[0]);
  draft.UnlistScopeChecked(false);
  if (typeof draft.StageScopeChecked === "function") {
    draft.StageScopeChecked(false);
  }
  draft.ScopeSubjectsInput(expected.package_ids.join("\n"));
  if (!draft.Valid()) {
    return { ...result, error: "NuGet rejected the exact policy fields" };
  }
  draft.CreateOrEdit();
  return {
    ...result,
    submitted: true,
    action: existing ? "edited" : "created",
    policy_id: existing?.id,
  };
}
