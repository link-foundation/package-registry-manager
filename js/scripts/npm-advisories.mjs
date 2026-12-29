const severities = new Set(["info", "low", "moderate", "high", "critical"]);

// npm also lists packages affected indirectly, with strings in via that
// refer to other entries. Require every chain to reach a real advisory.
export function collectAdvisories(
  vulnerabilities,
  failed = false,
  counts = {},
) {
  if (
    !counts ||
    typeof counts !== "object" ||
    Array.isArray(counts) ||
    Object.values(counts).some(
      (count) => !Number.isSafeInteger(count) || count < 0,
    )
  ) {
    throw new Error("npm audit returned invalid vulnerability counts");
  }
  const advisories = new Map();
  const visited = new Set();
  function visit(pkg) {
    if (visited.has(pkg)) {
      return;
    }
    const entry = vulnerabilities[pkg];
    if (!Array.isArray(entry?.via) || !entry.via.length) {
      throw new Error(`Invalid npm advisory chain for ${pkg}`);
    }
    for (const via of entry.via) {
      if (typeof via === "string") {
        if (visiting.has(via)) {
          throw new Error(`Circular npm advisory chain for ${pkg}`);
        }
        visiting.add(via);
        visit(via);
        visiting.delete(via);
        continue;
      }
      const id = via?.url?.split("/").pop() || via?.source;
      if (!id || !severities.has(via.severity)) {
        throw new Error(`Invalid npm advisory for ${pkg}`);
      }
      advisories.set(
        String(id),
        `${pkg}: ${via.title} (${via.severity}) ${via.url}`,
      );
    }
    visited.add(pkg);
  }
  const visiting = new Set();
  for (const pkg of Object.keys(vulnerabilities)) {
    visit(pkg);
  }
  if (
    (failed || Object.values(counts).some(Boolean)) &&
    advisories.size === 0
  ) {
    throw new Error("npm audit failed without advisory evidence");
  }
  return advisories;
}
