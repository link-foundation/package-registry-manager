import { branchAudit } from "./branch-audit.mjs";
import { githubServices } from "./github.mjs";
import { repositorySlug } from "./repository-identity.mjs";

export async function auditRepository(
  inspection,
  { github, branch, selected, failed } = {},
) {
  const slug = repositorySlug(inspection.repository);
  if (!slug) {
    return undefined;
  }
  let rest = github?.rest;
  if (!github) {
    try {
      rest = githubServices().rest;
    } catch {
      /* The report records missing access. */
    }
  }
  return branchAudit({
    slug,
    branch,
    root: inspection.repository.root,
    selected,
    failed,
    send: (endpoint, query) =>
      rest?.send(endpoint, query ? { method: "POST", body: query } : {}),
  });
}
