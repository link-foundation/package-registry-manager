#!/usr/bin/env node
// Audit the committed js/package-lock.json, skipping the
// advisories listed in .github/audit-ignore.txt.
//
// `npm audit` has no way to ignore a single advisory, and `bun audit --ignore`
// does, so this wrapper gives both lockfile audits the same ignore list. It
// fails on any advisory that is not listed, and rejects
// listed advisories that no longer match so stale entries get removed.
//
// Usage (from js/): node scripts/npm-audit.mjs

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { collectAdvisories } from "./npm-advisories.mjs";

const ignoreFile = new URL("../../.github/audit-ignore.txt", import.meta.url);

const ignored = new Set(
  readFileSync(ignoreFile, "utf8")
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean),
);

let report;
let failed = false;
try {
  report = execFileSync(
    "npm",
    ["audit", "--package-lock-only", "--audit-level=low", "--json"],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
} catch (error) {
  // npm audit exits non-zero whenever it finds anything; the JSON is still
  // on stdout. Anything else (no stdout) is a real failure.
  if (!error.stdout || error.status !== 1 || error.signal) {
    throw error;
  }
  failed = true;
  report = error.stdout;
}

const parsed = JSON.parse(report);
// npm also emits JSON on transport/authentication failures. Those are not
// empty successful audits: accepting them would silently disable this gate.
if (parsed.error) {
  throw new Error(
    `npm audit failed: ${parsed.error.code}: ${parsed.error.summary}`,
  );
}
if (
  !parsed.vulnerabilities ||
  typeof parsed.vulnerabilities !== "object" ||
  Array.isArray(parsed.vulnerabilities)
) {
  throw new Error("npm audit returned an invalid vulnerability report");
}
const { vulnerabilities } = parsed;
const advisories = collectAdvisories(
  vulnerabilities,
  failed,
  parsed.metadata?.vulnerabilities,
);

const unhandled = [...advisories].filter(([id]) => !ignored.has(id));
for (const [id, description] of advisories) {
  if (ignored.has(id)) {
    console.log(`ignored ${id} ${description}`);
  }
}
for (const id of ignored) {
  if (!advisories.has(id)) {
    process.exitCode = 1;
    console.log(
      `::error::${id} is listed in .github/audit-ignore.txt but no longer reported by npm audit; remove it`,
    );
  }
}
for (const [id, description] of unhandled) {
  console.log(`::error::${id} ${description}`);
}
if (unhandled.length > 0) {
  process.exit(1);
}
console.log(`npm audit: no unignored advisories (${advisories.size} ignored)`);
