import { parse } from "yaml";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { publishingPolicy } from "./publishing-state.mjs";

function document(source) {
  try {
    return parse(source, { maxAliasCount: 50 }) ?? {};
  } catch {
    return {};
  }
}

// Composite actions inherit the current workflow. Reusable jobs change it.
async function steps(root, list, seen = new Set()) {
  const result = [];
  for (const step of Array.isArray(list) ? list : []) {
    if (!step || step.if === false) {
      continue;
    }
    result.push(step);
    const action = /^[.$]\/([\w./-]+)$/.exec(step.uses)?.[1];
    if (
      !action ||
      seen.has(action) ||
      seen.size >= 20 ||
      action.split("/").includes("..")
    ) {
      continue;
    }
    seen.add(action);
    for (const name of ["action.yml", "action.yaml"]) {
      const file = await realpath(path.join(root, action, name)).catch(
        () => null,
      );
      if (!file || !file.startsWith(root + path.sep)) {
        continue;
      }
      const source = await readFile(file, "utf8").catch(() => "");
      result.push(...(await steps(root, document(source).runs?.steps, seen)));
      break;
    }
  }
  return result;
}

export async function auditNuget(root, workflows, packages) {
  const items = packages.filter((p) => p.registry === "nuget" && p.workflow);
  if (!items.length) {
    return;
  }
  // Compare resolved action paths with the same physical checkout, even via a path alias.
  const checkout = await realpath(root);
  const docs = new Map(workflows.map((w) => [w.name, document(w.contents)]));
  const scopes = new Map();
  for (const item of items) {
    const logins = new Set(),
      seen = new Set();
    let gate = false;
    async function visit(file, targets) {
      const jobs = docs.get(file)?.jobs ?? {};
      for (const key of targets ?? Object.keys(jobs)) {
        const job = jobs[key];
        if (
          !job ||
          job.if === false ||
          seen.has(`${file}/${key}`) ||
          seen.size >= 256
        ) {
          continue;
        }
        seen.add(`${file}/${key}`);
        if (job.needs) {
          await visit(file, [job.needs].flat());
        }
        const called = /^[.$]\/\.github\/workflows\/([\w.-]+\.ya?ml)$/.exec(
          job.uses,
        )?.[1];
        if (called) {
          await visit(called);
          continue;
        }
        const list = await steps(checkout, job.steps);
        gate ||= list.some(
          (step) =>
            !step["continue-on-error"] &&
            /check-nuget\.sh|\/api\/v2\/verifykey|PackageVerify|check package push scope/i.test(
              [step.name, step.run].join(" "),
            ),
        );
        if (!list.some((s) => /^nuget\/login@/i.test(s.uses))) {
          continue;
        }
        const environment = job.environment?.name ?? job.environment ?? null;
        const id = JSON.stringify([file, environment]);
        if (!scopes.has(id)) {
          scopes.set(id, { workflow: file, environment, package_ids: [] });
        }
        const scope = scopes.get(id);
        if (!scope.package_ids.includes(item.name)) {
          scope.package_ids.push(item.name);
        }
        scope.package_ids.sort();
        logins.add(scope);
        const text = list
          .map((s) => [s.uses, s.if, JSON.stringify(s.env)].join(" "))
          .join("\n");
        if (
          item.publishing_policy === "oidc-only" &&
          publishingPolicy([text], "nuget", true) === "oidc-or-static-key"
        ) {
          item.publishing_policy = "oidc-or-static-key";
        }
      }
    }
    await visit(
      item.workflow,
      item.workflow_jobs?.length ? item.workflow_jobs : undefined,
    );
    if (logins.size || gate) {
      item.nuget_logins = [...logins];
      item.nuget_preflight = {
        exchange: "unknown",
        package_verify: gate ? "unknown" : "not-detected",
        push: "unknown",
      };
    }
  }
}
