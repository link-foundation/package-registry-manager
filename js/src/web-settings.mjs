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
      `document.querySelector(".table--publisher-list") ? ${PYPI_PUBLISHERS_SCRIPT} : null`,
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
  const { workflow } = nugetWorkflowIdentity({ workflow: item.workflow }, item);
  const candidates = snapshot.policies.filter(
    (p) =>
      `${p.organization}/${p.repository}`.toLowerCase() ===
        slug.toLowerCase() &&
      p.workflow === workflow &&
      (p.environment ?? "") === (item.environment ?? ""),
  );
  const policy =
    candidates.find((p) => p.activation !== "inactive") ?? candidates[0];
  const result = {
    configured_publishers: candidates.map((p) => ({
      repository: slug,
      workflow: p.workflow,
      environment: p.environment || null,
      permissions: p.operations,
      activation: p.activation,
      package_ids: p.package_ids,
    })),
    publisher_settings_verified: false,
  };
  if (!policy) {
    return result;
  }
  const ids = JSON.parse(
    await identityCommand(
      "gh",
      ["api", `repos/${slug}`, "--jq", "[.owner.id,.id]"],
      options,
    ),
  );
  result.publisher_settings_verified =
    policy.activation === "active" &&
    policy.owner_id === String(ids[0]) &&
    policy.repository_id === String(ids[1]) &&
    policy.package_ids.some(
      (id) => id.toLowerCase() === item.name.toLowerCase(),
    ) &&
    policy.operations.some((op) =>
      ["package:push", "package:pushversion"].includes(op),
    );
  return result;
}
