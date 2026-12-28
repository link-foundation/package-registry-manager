// Read-only repository checks. Also embedded by the Rust CLI.
import { readdir, readFile, lstat } from "node:fs/promises";
import path from "node:path";

async function workflows(root, selected) {
  const dir = path.join(root, ".github", "workflows");
  const files = new Map();
  if (
    !(await lstat(path.dirname(dir)).catch(() => null))?.isDirectory() ||
    !(await lstat(dir).catch(() => null))?.isDirectory()
  ) {
    return [];
  }
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/[.]ya?ml$/i.test(entry.name)) {
      continue;
    }
    const content = await readFile(path.join(dir, entry.name), "utf8").catch(
      () => "",
    );
    files.set(entry.name, content.replace(/^\s*#.*$/gm, ""));
  }
  const chains = [];
  let visits = 0;
  const visit = (name, chain) => {
    if (
      ++visits > 1000 ||
      chain.includes(name) ||
      chain.length > 10 ||
      chains.length >= 100
    ) {
      return;
    }
    const source = files.get(name);
    if (!source) {
      return;
    }
    const next = [...chain, name];
    if (
      /github\.ref_protected/.test(source) &&
      /RELEASE_APP_CLIENT_ID/.test(source)
    ) {
      chains.push(next);
    }
    for (const match of source.matchAll(
      /\buses:\s*["']?\.\/\.github\/workflows\/([\w.-]+\.ya?ml)/g,
    )) {
      visit(match[1], next);
    }
  };
  for (const name of selected.length ? selected : files.keys()) {
    visit(name, []);
  }
  return {
    chains,
    usesPrivateKey: chains.some((chain) =>
      chain.some((file) =>
        /secrets\.RELEASE_APP_PRIVATE_KEY\b/.test(files.get(file)),
      ),
    ),
  };
}

function allowed(list, key) {
  return Array.isArray(list)
    ? list.map((entry) => entry[key]).filter(Boolean)
    : null;
}

export async function branchAudit({
  slug,
  branch,
  root,
  pages,
  selected = [],
  failed = [],
  send,
}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug ?? "")) {
    return undefined;
  }
  const base = `/repos/${slug}`;
  const unavailable = [];
  async function get(endpoint, query) {
    try {
      const { status, body } = await send(endpoint, query);
      if (status === 200 && body !== null) {
        return body;
      }
      if (status === 404) {
        return null;
      }
    } catch {
      /* Permission or transport failure. */
    }
    unavailable.push(endpoint);
    return undefined;
  }
  const settings = `https://github.com/${slug}/settings/branches`;
  const name = branch ?? (await get(base))?.default_branch;
  if (!name) {
    return {
      state: "unknown",
      settings,
      summary: `Branch protection unavailable. Check repository access at ${settings}`,
    };
  }
  const encoded = encodeURIComponent(name);
  const rules = await get(`${base}/rules/branches/${encoded}`);
  const classic = await get(`${base}/branches/${encoded}/protection`);
  const [owner, repo] = slug.split("/");
  const query = `query($owner:String!,$repo:String!,$ref:String!){repository(owner:$owner,name:$repo){ref(qualifiedName:$ref){branchProtectionRule{databaseId pattern restrictsPushes creator{login}}}}}`;
  const graph = await get("/graphql", {
    query,
    variables: { owner, repo, ref: `refs/heads/${name}` },
  });
  const ref = graph?.data?.repository?.ref;
  const matched = ref?.branchProtectionRule;
  const restrictions = classic?.restrictions;
  const sources = Array.isArray(rules)
    ? rules.map((rule) => ({
        type: rule.type,
        id: rule.ruleset_id,
        source: rule.ruleset_source,
        source_type: rule.ruleset_source_type,
      }))
    : null;
  const isClassic = Boolean(matched || classic);
  const knownAbsent = classic === null && ref?.branchProtectionRule === null;
  const state =
    isClassic || sources?.length
      ? "protected"
      : knownAbsent && sources
        ? "unprotected"
        : "unknown";
  const restricted =
    restrictions ||
    matched?.restrictsPushes ||
    sources?.some((rule) => rule.type === "update")
      ? true
      : sources && (classic || knownAbsent)
        ? false
        : null;
  const result = {
    branch: name,
    state,
    settings,
    push_restricted: restricted,
    rulesets: sources,
    classic: isClassic
      ? {
          pattern: matched?.pattern,
          id: matched?.databaseId,
          creator: matched?.creator?.login,
          restricts_pushes: restrictions
            ? true
            : (matched?.restrictsPushes ?? (classic ? false : null)),
          admins_enforced: classic?.enforce_admins?.enabled,
          users: allowed(restrictions?.users, "login"),
          teams: allowed(restrictions?.teams, "slug"),
          apps: allowed(restrictions?.apps, "slug"),
        }
      : knownAbsent
        ? false
        : null,
    unavailable,
  };
  const descriptions = [`${name} ${state}`];
  if (isClassic) {
    descriptions.push(
      `classic ${matched?.pattern ?? name} ${matched?.databaseId ?? ""}`.trim(),
    );
  }
  for (const rule of sources ?? []) {
    descriptions.push(
      `${rule.source_type ?? "unknown"} ${rule.source ?? ""} ${rule.type}`,
    );
  }
  descriptions.push(
    `push restrictions ${restricted === null ? "unknown" : restricted ? "present" : "absent"}`,
  );
  const { chains = [], usesPrivateKey } = await workflows(root, selected).catch(
    () => ({}),
  );
  if (chains.length) {
    let identity = "unverified";
    const presence = async (kind, key) => {
      for (const scope of [kind, `organization-${kind}`]) {
        for (let page = 1; page <= 20; page++) {
          const doc = await get(
            `${base}/actions/${scope}?per_page=100&page=${page}`,
          );
          if (!Array.isArray(doc?.[kind])) {
            return "unknown";
          }
          const match = doc[kind].find((entry) => entry.name === key);
          if (match) {
            if (
              kind === "variables" &&
              match.value &&
              Array.isArray(restrictions?.apps)
            ) {
              const apps = restrictions.apps;
              if (apps.some((app) => app.client_id === match.value)) {
                identity = "listed in classic push allowances";
              } else if (apps.every((app) => app.client_id)) {
                identity = "absent from classic push allowances";
              }
            }
            return kind === "variables" && !match.value ? "empty" : scope;
          }
          if (doc[kind].length < 100) {
            break;
          }
          if (page === 20) {
            return "unknown";
          }
        }
      }
      return "missing";
    };
    const client = await presence("variables", "RELEASE_APP_CLIENT_ID");
    const key = await presence("secrets", "RELEASE_APP_PRIVATE_KEY");
    const annotations = [];
    if (!failed.length && !selected.length) {
      const runs = await get(
        `${base}/actions/runs?branch=${encoded}&per_page=30`,
      );
      const latest = new Map();
      for (const run of runs?.workflow_runs ?? []) {
        if (
          !["push", "workflow_dispatch"].includes(run.event) ||
          latest.has(run.path) ||
          !chains.some((chain) => run.path === `.github/workflows/${chain[0]}`)
        ) {
          continue;
        }
        latest.set(run.path, run);
      }
      failed = [...latest.values()]
        .filter((run) => run.conclusion === "failure")
        .map((run) => run.id);
    }
    for (const id of new Set(failed.filter(Number.isSafeInteger))) {
      const collect = pages ?? (await import("./github-pages.mjs")).githubPages;
      const read = async (path) => {
        const { status, body } = await send(path);
        if (status !== 200) {
          throw new Error(String(status));
        }
        return body;
      };
      const list = async (path, key) =>
        collect(read, path, key).catch(() => {
          unavailable.push(path);
          return null;
        });
      const jobs = {
        jobs: await list(`${base}/actions/runs/${id}/jobs`, "jobs"),
      };
      for (const job of jobs?.jobs ?? []) {
        if (
          job.conclusion !== "failure" ||
          !(
            /prepar/i.test(job.name) ||
            job.steps?.some(
              (s) => s.conclusion === "failure" && /changelog/i.test(s.name),
            )
          )
        ) {
          continue;
        }
        const check = job.check_run_url?.match(/check-runs\/(\d+)$/)?.[1];
        const notes = check
          ? await list(`${base}/check-runs/${check}/annotations`, null)
          : null;
        annotations.push({
          job: job.name,
          failed_steps: job.steps
            ?.filter((s) => s.conclusion === "failure")
            .map((s) => s.name),
          release_app: Array.isArray(notes)
            ? notes.some((note) =>
                /RELEASE_APP|release app/i.test(note.message),
              )
            : null,
        });
      }
    }
    const blocker =
      annotations.some((a) => a.release_app) ||
      (state === "protected" &&
        (["missing", "empty"].includes(client) ||
          (usesPrivateKey && key === "missing")));
    const action =
      restricted === false
        ? "Review the ref_protected guard. Rules can protect a ref without restricting routine pushes."
        : "Check the approved release identity against push allowances and repository policy.";
    result.release_preparation = {
      chains,
      client_id: client,
      private_key: key,
      annotations,
      blocker: blocker ? "release-app-configuration" : null,
      authorized_identity: identity,
      action: `${action} Verify the caller passes the intended App credentials. After review, rerun only the current failed preparation and dependents. Registry authentication is a separate check.`,
    };
    if (blocker) {
      descriptions.push(
        "Release preparation blocked by Release App configuration",
      );
    }
    for (const annotation of annotations) {
      descriptions.push(
        `${annotation.job} failed at ${annotation.failed_steps?.join(", ") || "unknown step"}. Release App annotation ${annotation.release_app ?? "unknown"}`,
      );
    }
    descriptions.push(
      `Release App guard ${chains.map((chain) => chain.join(" → ")).join(", ")}. Client ID ${client}, private key ${key}. Identity ${identity}. ${result.release_preparation.action}`,
    );
  }
  if (graph?.errors || !ref) {
    unavailable.push("matching branch rule");
  }
  if (unavailable.length) {
    descriptions.push("Some evidence unavailable. Check read permissions.");
  }
  result.summary = [...descriptions, settings].join(". ");
  return result;
}
