import { localSource } from "./conan-evidence.mjs";

export async function references(root, locks) {
  const runtime = new Set(),
    build = new Set(),
    unmapped = [];
  const read = localSource(root);
  for (const file of locks) {
    const data = JSON.parse(await read(file));
    for (const key of [
      "requires",
      "build_requires",
      "python_requires",
      "config_requires",
    ]) {
      for (const entry of data[key] ?? []) {
        const ref = entry.split(/[<#]/)[0];
        if (!/^[a-z0-9_+.-]+\/[a-z0-9_+.-]+$/i.test(ref)) {
          unmapped.push(`${file}#${key}`);
        } else {
          (key === "requires" ? runtime : build).add(ref);
        }
      }
    }
  }
  return { runtime: [...runtime].sort(), build: [...build].sort(), unmapped };
}

export function coverage(expected, seen = [], unmapped = []) {
  const scanned = new Set(seen);
  const missing = {};
  for (const kind of ["runtime", "build"]) {
    missing[kind] = expected[kind].filter((r) => !scanned.has(r));
  }
  const unknown = [...expected.unmapped, ...unmapped];
  const complete =
    !!(expected.runtime.length + expected.build.length) &&
    !missing.build.length &&
    !missing.runtime.length &&
    !unknown.length;
  return { expected, missing, unmapped: unknown, complete };
}

// A scanner's machine-readable result can document coverage. An inventory
// without a completed analysis has no evidence for any component.
export function scannerCoverage(expected, report) {
  const seen = [],
    unmapped = [];
  if (report?.status === "completed" && Array.isArray(report.results)) {
    for (const result of report.results) {
      const match = /^pkg:conan\/([\w.+-]+)@([\w.+-]+)$/.exec(result?.purl);
      if (match && Number.isInteger(result.findings) && result.findings >= 0) {
        seen.push(`${match[1]}/${match[2]}`);
      } else {
        unmapped.push(`result-${seen.length + unmapped.length + 1}`);
      }
    }
  }
  return coverage(expected, seen, unmapped);
}
