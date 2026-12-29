import { PYPI_PUBLISHERS_SCRIPT } from "./repository-repair.mjs";
import {
  publisherIdentities,
  repositorySlug,
  identityCommand,
} from "./repository-identity.mjs";
import { nugetWorkflowIdentity } from "./nuget-policy.mjs";
import nugetPage from "./nuget-page.mjs";

// Only read server-backed settings. A redirect, challenge, or unrecognized
// page must never turn into an empty list of publishers.
export async function webSettings(page, item, repo, options) {
  if (item.registry === "pypi") {
    const rows = await page.evaluate(
      `(() => {
        const table = document.querySelector(".table--publisher-list");
        if (!table) return null;
        const rows = ${PYPI_PUBLISHERS_SCRIPT};
        return rows.length === table.querySelectorAll("tbody tr").length ? rows : null;
      })()`,
    );
    if (!Array.isArray(rows)) {
      throw new Error("PyPI settings unavailable");
    }
    return { configured_publishers: publisherIdentities(rows) };
  }
  const snapshot = await page.evaluate(`(${nugetPage.toString()})()`);
  if (
    !snapshot.ready ||
    !snapshot.username ||
    snapshot.error ||
    snapshot.pending
  ) {
    throw new Error("NuGet settings unavailable");
  }
  const slug = repositorySlug(repo);
  const logins = item.nuget_logins?.length
    ? item.nuget_logins
    : [
        {
          ...nugetWorkflowIdentity(
            { workflow: item.workflow, environment: item.environment },
            item,
          ),
          package_ids: [item.name],
        },
      ];
  const relevant = snapshot.policies.filter(
    (p) =>
      `${p.organization}/${p.repository}`.toLowerCase() ===
        slug.toLowerCase() &&
      (logins.some((login) => login.workflow === p.workflow) ||
        p.package_ids.some(
          (id) => id.toLowerCase() === item.name.toLowerCase(),
        )),
  );
  // Gallery evaluates policies in creation order, before checking scopes.
  const policies = logins.map((login) => {
    const candidates = relevant
      .filter(
        (p) =>
          p.workflow === login.workflow &&
          (p.environment ?? "") === (login.environment ?? ""),
      )
      .sort((a, b) => a.evaluation_order - b.evaluation_order);
    return candidates.find((p) => p.activation !== "inactive") ?? candidates[0];
  });
  const result = {
    configured_publishers: relevant.map((p) => ({
      repository: slug,
      workflow: p.workflow,
      environment: p.environment || null,
      permissions: p.operations,
      activation: p.activation,
      package_ids: p.package_ids,
      package_owner: p.package_owner,
    })),
    publisher_settings_verified: false,
  };
  if (policies.some((p) => !p)) {
    return result;
  }
  const output = await identityCommand(
    "gh",
    ["api", `repos/${slug}`, "--jq", "[.owner.id,.id]"],
    options,
  );
  if (!output) {
    delete result.publisher_settings_verified;
    result.publisher_settings_reason =
      "check GitHub repository and owner IDs with gh api before trusting this NuGet policy";
    return result;
  }
  const ids = JSON.parse(output);
  result.publisher_settings_verified = policies.every(
    (policy, index) =>
      Boolean(policy.package_owner) &&
      ["active", "temporarily-active"].includes(policy.activation) &&
      policy.owner_id === String(ids[0]) &&
      policy.repository_id === String(ids[1]) &&
      policy.package_ids.length === logins[index].package_ids.length &&
      logins[index].package_ids.every((id) =>
        policy.package_ids.some(
          (actual) => actual.toLowerCase() === id.toLowerCase(),
        ),
      ) &&
      policy.operations.length === 1 &&
      policy.operations.some((op) =>
        ["package:push", "package:pushversion"].includes(op),
      ),
  );
  return result;
}
