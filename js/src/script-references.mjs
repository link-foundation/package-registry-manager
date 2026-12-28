const SCRIPT_REFERENCE =
  /^(?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:mjs|cjs|js|mts|cts|ts|rs|sh|bash|py)$/;
/** Lists repository script paths that a job's lines run, such as `node x.mjs`. */
export function scriptReferences(lines) {
  const references = new Set();
  for (const line of lines) {
    // A release can run a copy of a script under a runtime directory.
    // Only the literal suffix can be resolved against the checkout.
    const text = line.replace(
      /\$\{\{\s*github\.workspace\s*\}\}/g,
      "$GITHUB_WORKSPACE",
    );
    for (const token of text.split(/[\s"'=;()|&]+/)) {
      const reference = token.replace(/^\$(?:\{\w+\}|\w+)\//, "");
      if (SCRIPT_REFERENCE.test(reference)) {
        references.add(reference);
      }
    }
  }
  return [...references];
}

export function checksScript(line, script, contents, registry) {
  // A script with an argv-based release dispatcher also serves preflight and
  // verification steps. Those explicit subcommands do not publish.
  if (!/\bprocess\.argv\b/.test(contents)) {
    return false;
  }
  const suffix = line.slice(line.indexOf(script) + script.length);
  const provider = /^["']?\s+["']?(nuget|pypi)\b/.exec(suffix);
  if (provider && provider[1] !== registry) {
    return true;
  }
  return /^["']?\s+["']?(?:check|verify|preflight|pack|test|dry-run)(?:["'\s;&|]|$)/.test(
    suffix,
  );
}
