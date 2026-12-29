/** Identity fields are independent: NuGet profile, package owner and GitHub subject. */
export function validateNugetPolicy(policy) {
  const required = [
    "username",
    "package_owner",
    "organization",
    "repository",
    "workflow",
    "owner_id",
    "repository_id",
  ];
  for (const field of required) {
    if (
      !String(policy[field] ?? "").trim() ||
      /^(?:MyPackage|Your[ -]?Name|your[-_].*|OWNER|REPO|example|placeholder)$/i.test(
        String(policy[field]),
      )
    ) {
      throw new Error(`NuGet policy requires an actual ${field}`);
    }
  }
  if (
    !["owner_id", "repository_id"].every((field) =>
      /^\d+$/.test(String(policy[field])),
    )
  ) {
    throw new Error("NuGet policy requires immutable numeric GitHub IDs");
  }
  if (!/^[\w.-]+\.ya?ml$/.test(policy.workflow)) {
    throw new Error("NuGet policy requires a workflow filename");
  }
  if (
    !Array.isArray(policy.package_ids) ||
    !policy.package_ids.length ||
    policy.package_ids.some(
      (id) =>
        !/^[a-z0-9_.-]+$/i.test(id) ||
        /^(MyPackage|PackageName|example)$/i.test(id),
    )
  ) {
    throw new Error("NuGet policy requires exact, non-template package IDs");
  }
  if (
    !Array.isArray(policy.operations) ||
    policy.operations.length !== 1 ||
    policy.operations.some(
      (operation) =>
        !["package:push", "package:pushversion"].includes(operation),
    )
  ) {
    throw new Error("NuGet policy requires one explicit publish operation");
  }
  return policy;
}

/** Gallery and its OIDC evaluator order by creation, before checking package scopes. */
export function nugetPolicyState(policies, expected, actualUsername) {
  validateNugetPolicy(expected);
  if (actualUsername?.toLowerCase() !== expected.username.toLowerCase()) {
    return { status: "wrong-account", verified: false };
  }
  const fields = ["organization", "repository"];
  const matches = policies.filter(
    (policy) =>
      fields.every(
        (field) =>
          String(policy[field] ?? "").toLowerCase() ===
          String(expected[field] ?? "").toLowerCase(),
      ) &&
      ["workflow", "environment"].every(
        (field) =>
          String(policy[field] ?? "") === String(expected[field] ?? ""),
      ),
  );
  if (
    matches.length > 1 &&
    (matches.some(
      (policy) =>
        !Number.isSafeInteger(policy.evaluation_order) ||
        policy.evaluation_order < 0,
    ) ||
      new Set(matches.map((policy) => policy.evaluation_order)).size !==
        matches.length)
  ) {
    return { status: "duplicate", verified: false };
  }
  if (!matches.length) {
    return { status: "missing-or-mismatched", verified: false };
  }
  matches.sort((a, b) => a.evaluation_order - b.evaluation_order);
  const eligible = matches.filter((policy) => policy.activation !== "inactive");
  const policy = eligible[0] ?? matches[0];
  if (
    String(policy.package_owner ?? "").toLowerCase() !==
    expected.package_owner.toLowerCase()
  ) {
    return { status: "owner-conflict", verified: false, policy_id: policy.id };
  }
  const bound = ["owner_id", "repository_id"].every(
    (field) => String(policy[field] ?? "") === String(expected[field]),
  );
  const scopesMatch = (candidate) =>
    ["package_ids", "operations"].every(
      (field) =>
        JSON.stringify(
          [...(candidate[field] ?? [])].map((s) => s.toLowerCase()).sort(),
        ) ===
        JSON.stringify([...expected[field]].map((s) => s.toLowerCase()).sort()),
    );
  const shadowed = eligible
    .filter((candidate) => candidate !== policy && scopesMatch(candidate))
    .map((candidate) => candidate.id);
  const status = !bound
    ? "immutable-identity-unverified"
    : !scopesMatch(policy)
      ? shadowed.length
        ? "shadowed"
        : "scope-mismatch"
      : (policy.activation ?? "unknown");
  return {
    status,
    verified: status === "active",
    ready_for_publish: ["active", "temporarily-active"].includes(status),
    policy_id: policy.id,
    ...(shadowed.length ? { shadowed_policy_ids: shadowed } : {}),
  };
}

/** PackageVerify does not establish push authorization, especially for OIDC push-only keys. */
export function nugetVerificationEvidence(status, body, options = {}) {
  const secrets = options.secrets ?? [];
  let diagnostic = String(body ?? "");
  for (const secret of secrets.filter(Boolean)) {
    diagnostic = diagnostic.replaceAll(secret, "[REDACTED]");
  }
  return {
    http_status: status,
    diagnostic: diagnostic.slice(0, 4000),
    authentication: [401, 403].includes(status)
      ? "rejected-by-verification-endpoint"
      : status >= 200 && status < 300
        ? "accepted-by-verification-endpoint"
        : "unknown",
    authorization: "unknown",
    publication: "unverified",
    reason: options.derivedKey
      ? "derived verification key changes the subject; original policy package scope is unproven"
      : status === 400
        ? "PackageVerify rejection cause unknown. A push-only key is not proven invalid"
        : "verification endpoint evidence is separate from actual push acceptance",
  };
}

/** OIDC always wins; never validate or rotate a fallback when OIDC succeeded. */
export async function publishNugetArtifact(artifact, adapter) {
  const attempts = [];
  const oidc = adapter.username
    ? await adapter
        .login()
        .catch(() => ({ status: "failed", reason: "OIDC exchange failed" }))
    : { status: "unavailable", reason: "NuGet profile username is missing" };
  attempts.push({
    method: "trusted-publishing",
    status: oidc.status,
    reason: oidc.reason,
  });
  const candidates = [
    { method: "trusted-publishing", value: oidc.key },
    { method: "token-fallback", value: adapter.fallback },
  ].filter((c) => c.value);
  const fingerprint = await adapter.fingerprint(artifact);
  for (const candidate of candidates) {
    if ((await adapter.fingerprint(artifact)) !== fingerprint) {
      throw new Error("validated NuGet artifact changed before retry");
    }
    const result = await adapter.push(artifact, candidate.value);
    attempts.push({
      method: candidate.method,
      status: result.status,
      reason: result.reason,
    });
    if (result.status === "accepted") {
      return {
        selected_method: candidate.method,
        attempts,
        publication: "accepted",
        trust_repaired: candidate.method === "trusted-publishing",
      };
    }
    if (
      !["authentication-failed", "authorization-failed"].includes(result.status)
    ) {
      return {
        selected_method: candidate.method,
        attempts,
        publication: "unverified",
        trust_repaired: false,
      };
    }
    const accepted = await adapter.exactVersionExists(artifact);
    if (accepted === true) {
      return {
        selected_method: candidate.method,
        attempts,
        publication: "already-present",
        trust_repaired: false,
      };
    }
    if (accepted !== false) {
      return {
        selected_method: candidate.method,
        attempts,
        publication: "unknown",
        trust_repaired: false,
      };
    }
  }
  return {
    selected_method: "none",
    attempts,
    publication: "unverified",
    trust_repaired: false,
  };
}

/** NuGet evaluates the publishing callee; CI retries still use the caller. */
export function nugetWorkflowIdentity(publisher, pkg) {
  const workflows = [
    ...new Set(
      (pkg.workflow_callees ?? []).map((chain) => {
        const parts = chain.split(" -> ");
        return parts.at(-2);
      }),
    ),
  ];
  if (
    workflows.some((file) => !/^[\w.-]+\.ya?ml$/.test(file)) ||
    workflows.length > 1 ||
    (pkg.warnings ?? []).some(
      (warning) =>
        warning.includes("publishing jobs") &&
        warning.includes("different environments"),
    )
  ) {
    throw new Error(
      "ambiguous NuGet publishing workflow or environment; select an exact publishing identity",
    );
  }
  return { ...publisher, workflow: workflows[0] ?? publisher.workflow };
}

// Only an explicitly reviewed entry can authorize a shared scope.
export function nugetTargets(base, settings, pkg) {
  const { policies, ...defaults } = settings;
  const logins = pkg.nuget_logins?.length
    ? pkg.nuget_logins
    : [
        {
          workflow: base.workflow,
          environment: base.environment,
          package_ids: [pkg.name],
        },
      ];
  if (logins.length > 1 && !Array.isArray(policies)) {
    throw new Error(
      `Review nuget.policies for each discovered login before resuming setup: ${JSON.stringify(logins)}`,
    );
  }
  const targets = logins.map((login) => {
    const configured = policies?.filter(
      (p) =>
        p.workflow === login.workflow &&
        (p.environment ?? "") === (login.environment ?? ""),
    );
    if (configured && configured.length !== 1) {
      throw new Error(
        `Review exactly one nuget.policies entry for ${JSON.stringify(login)}. Resume setup with the same signed-in profile.`,
      );
    }
    const entry = configured?.[0] ?? defaults;
    const ids = entry.package_ids ?? [pkg.name];
    if (
      (policies || pkg.nuget_logins?.length) &&
      JSON.stringify([...ids].sort()) !==
        JSON.stringify([...login.package_ids].sort())
    ) {
      throw new Error(
        `Review exact nuget.policies scope ${JSON.stringify(login)} before resuming setup`,
      );
    }
    if (!ids.some((id) => id.toLowerCase() === pkg.name.toLowerCase())) {
      throw new Error(
        "selected package is outside configured NuGet policy IDs",
      );
    }
    if (login.environment?.includes("${{")) {
      throw new Error("Resolve the NuGet environment before setup");
    }
    return validateNugetPolicy({
      ...base,
      workflow: login.workflow,
      environment: login.environment,
      username: settings.username,
      package_owner: entry.package_owner ?? defaults.package_owner,
      operations: entry.operations ?? defaults.operations,
      package_ids: ids,
    });
  });
  return targets;
}

export function memoryReady(snapshot, expected) {
  const shared = ["Platform.Memory", "Platform.Memory.TemplateLibrary"];
  return (
    !expected.environment &&
    [
      ["csharp.yml", shared.slice(0, 1)],
      ["deploy-cpp.yml", shared.slice(1)],
      ["prepare-release.yml", shared],
    ].every(
      ([workflow, package_ids]) =>
        nugetPolicyState(
          snapshot.policies,
          {
            ...expected,
            workflow,
            package_ids,
            operations: ["package:pushversion"],
          },
          snapshot.username,
        ).verified,
    )
  );
}
