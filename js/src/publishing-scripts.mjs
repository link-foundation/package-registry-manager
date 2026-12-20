const JAVASCRIPT = /\.(?:[cm]?[jt]s)$/;
const RUNNER = String.raw`\b(?:exec(?:File)?|spawn|run)(?:Sync)?`;
const NODE_CALL = new RegExp(
  String.raw`${RUNNER}\s*\(\s*(["'])(npm|pnpm|yarn|cargo)\1\s*,\s*`,
  "g",
);

function publishArray(args) {
  const end = args.indexOf("]");
  return (
    end >= 0 &&
    /^\[\s*(["'])publish\1\s*(?:,|\])/u.test(args) &&
    !args.slice(0, end + 1).includes("--dry-run")
  );
}

/**
 * Helpers that run the command they are given, such as
 * `const run = (command, args) => spawnSync(command, args)`. They hide the
 * registry behind a later call, so the literal call scan cannot see through
 * them on its own.
 */
function forwardingHelpers(source) {
  const helpers = new Map();
  for (const match of source.matchAll(
    /\bfunction\s+(\w+)\s*\(\s*(\w+)[^)]*\)\s*\{/g,
  )) {
    const body = source.slice(match.index, match.index + 800);
    if (new RegExp(`${RUNNER}\\s*\\(\\s*${match[2]}\\s*,`).test(body)) {
      helpers.set(match[1], match[2]);
    }
  }
  for (const match of source.matchAll(
    /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:\(([^)]*)\)|(\w+))\s*=>/g,
  )) {
    const first = (match[2] ?? match[3] ?? "")
      .split(",")[0]
      ?.trim()
      .replace(/=.*$/, "");
    if (!first || !/^\w+$/.test(first)) {
      continue;
    }
    const body = source.slice(match.index, match.index + 800);
    if (new RegExp(`${RUNNER}\\s*\\(\\s*${first}\\s*,`).test(body)) {
      helpers.set(match[1], first);
    }
  }
  return helpers;
}

/** Whether a variable holds a publish argument vector, never a dry run. */
function declaresPublishArray(source, name) {
  const declarations = source.matchAll(
    new RegExp(
      String.raw`\b(?:const|let|var)\s+${name}\s*=\s*(?:\[([^\]]*)\]|new\s+Array\s*\(([^)]*)\))`,
      "g",
    ),
  );
  return [...declarations].some(([, literal, explicit]) => {
    const body = literal ?? explicit ?? "";
    return (
      /^\s*(["'])publish\1\s*(?:,|$)/.test(body) && !body.includes("--dry-run")
    );
  });
}

function nodePublishes(source, registry) {
  const forwards = new Set();
  const functions = [
    ...source.matchAll(/\bfunction\s+(\w+)\s*\(\s*(\w+)[^\n]*?\)\s*\{/g),
  ];
  for (const call of source.matchAll(NODE_CALL)) {
    if ((call[2] === "cargo") !== (registry === "crates-io")) {
      continue;
    }
    const args = source.slice(call.index + call[0].length);
    if (publishArray(args)) {
      return true;
    }
    const enclosing = functions.findLast(
      (item) => item.index + item[0].length <= call.index,
    );
    if (
      enclosing &&
      !/^}/m.test(
        source.slice(enclosing.index + enclosing[0].length, call.index),
      ) &&
      new RegExp(`^${enclosing[2]}\\s*[,)]`).test(args)
    ) {
      forwards.add(enclosing[1]);
    }
  }
  for (const name of forwardingHelpers(source).keys()) {
    forwards.add(name);
  }
  // Follow a defaulted callback such as `run = runNpm` as well as calls
  // to the helper itself.
  for (const [, alias, helper] of source.matchAll(
    /\b(\w+)\s*=\s*(\w+)\s*[,)}]/g,
  )) {
    if (forwards.has(helper)) {
      forwards.add(alias);
    }
  }
  for (const name of forwards) {
    const calls = source.matchAll(
      new RegExp(
        String.raw`\b${name}\s*\(\s*(["'])(npm|pnpm|yarn|cargo)\1\s*,\s*`,
        "g",
      ),
    );
    for (const call of calls) {
      if ((call[2] === "cargo") !== (registry === "crates-io")) {
        continue;
      }
      const args = source.slice(call.index + call[0].length);
      const variable = /^\s*(\w+)\s*[,)]/.exec(args)?.[1];
      if (
        publishArray(args) ||
        (variable && declaresPublishArray(source, variable))
      ) {
        return true;
      }
    }
  }
  return [...source.matchAll(/\b(\w+)\s*\(\s*(?=\[)/g)].some(
    (call) =>
      forwards.has(call[1]) &&
      publishArray(source.slice(call.index + call[0].length)),
  );
}

function rustPublishes(source) {
  const command = String.raw`Command::new\s*\(\s*"cargo"\s*\)`;
  const publish = String.raw`\s*\.\s*arg\s*\(\s*"publish"\s*\)`;
  const usable = (statement) => !statement.includes("--dry-run");
  if (
    [...source.matchAll(new RegExp(`${command + publish}[^;]*`, "g"))].some(
      ([statement]) => usable(statement),
    )
  ) {
    return true;
  }
  const bindings = new RegExp(
    String.raw`\blet\s+(?:mut\s+)?(\w+)\s*=\s*` + command + String.raw`\s*;`,
    "g",
  );
  return [...source.matchAll(bindings)].some((binding) => {
    // Ignore an optional flag added in its own branch. Keep dry-run
    // guards that also construct or execute the publish command.
    const tail = source
      .slice(binding.index + binding[0].length)
      .replace(
        new RegExp(
          String.raw`\bif\s+[^{};]+\{\s*${binding[1]}\s*\.\s*args?\s*\(\s*\[?\s*"--dry-run"\s*,?\s*\]?\s*\)\s*;\s*\}`,
          "g",
        ),
        "",
      );
    const args = [
      ...tail.matchAll(
        new RegExp(
          String.raw`\b` + binding[1] + String.raw`\s*\.\s*args?\s*\([^;]*`,
          "g",
        ),
      ),
    ];
    return (
      args.some(([statement]) =>
        new RegExp(`^${binding[1]}${publish}`).test(statement),
      ) && args.every(([statement]) => usable(statement))
    );
  });
}

/** Recognize argument-vector publish calls in Node and Rust scripts. */
export function publishesWithWrapper(lines, registry, script) {
  if (JAVASCRIPT.test(script) && ["npm", "crates-io"].includes(registry)) {
    return nodePublishes(lines.join("\n"), registry);
  }
  if (script.endsWith(".rs") && registry === "crates-io") {
    return rustPublishes(lines.join("\n"));
  }
  return false;
}
