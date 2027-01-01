import { execFileSync } from "node:child_process";

export function prerequisites(jobs, publishers) {
  const required = new Map();
  for (const id of publishers ?? []) {
    const job = jobs[id];
    if (!job?.needs) {
      continue;
    }
    const condition = String(job.if ?? "")
      .replace(/\s+/g, "")
      .replaceAll('"', "'")
      .replace(/\['([\w-]+)'\]/g, ".$1");
    for (const key of [job.needs].flat()) {
      if (typeof key !== "string") {
        continue;
      }
      const label = jobs[key]?.name ?? key;
      const strict =
        !/always\(|cancelled\(|failure\(/.test(condition) ||
        condition.includes(`needs.${key}.result=='success'`);
      required.set(key, {
        key,
        label: label.split("${{")[0].replace(/[ (:-]+$/, "") || key,
        strict: strict || required.get(key)?.strict === true,
      });
    }
  }
  return [...required.values()];
}

export function blockers(required, jobs, name, log) {
  const blocked = [];
  for (const { key, label, strict } of required) {
    const matches = jobs.filter(
      (j) =>
        j.name === label ||
        j.name.startsWith(`${label} (`) ||
        j.name.startsWith(`${label} / `),
    );
    if (!matches.length) {
      blocked.push(`${key} (missing)`);
    }
    for (const job of matches) {
      if (
        job.conclusion === "success" ||
        (!strict && job.conclusion === "skipped")
      ) {
        continue;
      }
      if (job.conclusion === "failure" && /preflight/i.test(key)) {
        const failed = job.steps?.filter((s) => s.conclusion === "failure");
        if (failed?.length === 1) {
          let output;
          try {
            output = log(job);
          } catch {
            output = "";
          }
          const missing =
            output.includes(
              `npm trusted publisher verification failed for ${name} (HTTP 404). The package is unavailable publicly`,
            ) ||
            output.includes(
              `npm has no package ${name} yet, and npm configures trusted publishing only for published packages.`,
            );
          if (
            missing &&
            !/refusing to release with (?!1 )\d+ refused|FAIL: (?!npm )/.test(
              output,
            )
          ) {
            continue;
          }
        }
      }
      blocked.push(
        `${job.name} ${job.conclusion ?? "pending"} ${job.html_url}`,
      );
    }
  }
  return blocked;
}

export function checkRelease(
  { root, slug, item, workflow, worktree },
  run = execFileSync,
) {
  if (!item.release_prerequisites?.length) {
    return;
  }
  const read = (cmd, args, cwd = root) =>
    run(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    const sha = read("git", ["rev-parse", "HEAD"], worktree ?? root);
    if (
      !/^[a-f0-9]{40}$/.test(sha) ||
      !slug ||
      workflow !== item.workflow ||
      !/^[-.\w]+\.ya?ml$/.test(workflow)
    ) {
      throw new Error();
    }
    if (
      worktree &&
      (read("git", ["rev-parse", "HEAD"]) !== sha ||
        read("git", ["diff", "--name-only", "HEAD", "--", ".github/workflows"])
          .length)
    ) {
      return "Inspect the clean fetched release revision before bootstrap.";
    }
    const api = (path) =>
      JSON.parse(
        read("gh", [
          "api",
          `repos/${slug}/actions/${path}`,
          "--paginate",
          "--slurp",
        ]),
      );
    const runInfo = api(
      `workflows/${workflow}/runs?event=push&head_sha=${sha}&per_page=100`,
    )
      .flatMap((p) => p.workflow_runs)
      .find((r) => r.head_sha === sha && r.event === "push");
    if (!runInfo) {
      return `No matching push run for ${sha}`;
    }
    const jobs = api(
      `runs/${runInfo.id}/jobs?filter=latest&per_page=100`,
    ).flatMap((p) => p.jobs);
    const failed = blockers(item.release_prerequisites, jobs, item.name, (j) =>
      read("gh", [
        "run",
        "view",
        "--repo",
        slug,
        "--job",
        String(j.id),
        "--log-failed",
      ]),
    );
    if (failed.length) {
      return `Required release checks for ${sha} are blocked. ${failed.join(
        ", ",
      )}`;
    }
  } catch {
    return "Required release checks could not be verified for this revision.";
  }
}
