import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";

const execute = promisify(execFile);
export async function distributionEvidence(
  root,
  slug,
  packages,
  releases,
  run = async (program, args) =>
    (
      await execute(program, args, {
        cwd: root,
        timeout: 30000,
        maxBuffer: 8 * 1024 * 1024,
      })
    ).stdout,
) {
  const cache = new Map();
  function read(endpoint, binary = false) {
    if (!cache.has(endpoint)) {
      cache.set(
        endpoint,
        run("gh", [
          "api",
          endpoint,
          ...(binary ? ["-H", "Accept: application/octet-stream"] : []),
        ]),
      );
    }
    return cache.get(endpoint);
  }
  for (const item of packages) {
    const release = releases.find((r) => r.workflow === item.workflow);
    if (!release?.run || !item.workflow || !item.publishable) {
      continue;
    }
    if (item.registry === "cmake" && item.version) {
      const files = [
        item.workflow,
        ...(item.workflow_callees ?? []).flatMap((s) => s.split(" -> ")),
      ];
      for (const file of new Set(
        files.filter((f) => /^[\w.-]+\.ya?ml$/.test(f)),
      )) {
        const source = await readFile(
          path.join(root, ".github/workflows", file),
          "utf8",
        ).catch(() => "");
        const tagPrefix = /^\s*TAG="([\w.-]+)\$\{PACKAGE_VERSION\}"/m.exec(
          source,
        )?.[1];
        const asset = /asset=([\w.-]+)\$PACKAGE_VERSION(\.tar\.gz|\.zip)"/.exec(
          source,
        );
        if (
          !asset ||
          !tagPrefix ||
          !source.includes("$ASSET.sha256") ||
          !source.includes("gh release")
        ) {
          continue;
        }
        const tag = tagPrefix + item.version,
          archive = asset[1] + item.version + asset[2];
        const evidence = {
          tag,
          archive,
          state: "unknown",
          consumer: "unknown",
        };
        item.github_distribution = evidence;
        item.action = "Check GitHub release assets and checksum";
        try {
          const doc = JSON.parse(
            await read(
              `repos/${slug}/releases/tags/${encodeURIComponent(tag)}`,
            ),
          );
          const ref = JSON.parse(
            await read(`repos/${slug}/commits/${encodeURIComponent(tag)}`),
          );
          evidence.commit = ref.sha;
          const sha = release.run.head_sha;
          if (
            !sha ||
            doc.tag_name !== tag ||
            doc.draft ||
            evidence.commit !== sha
          ) {
            continue;
          }
          const uploaded = (name) =>
            doc.assets.find(
              (a) => a.name === name && a.state === "uploaded" && a.size > 0,
            );
          const tar = uploaded(archive),
            sum = uploaded(`${archive}.sha256`);
          if (
            !tar ||
            !sum ||
            !Number.isSafeInteger(sum.id) ||
            sum.size > 4096
          ) {
            continue;
          }
          const value = await read(
            `repos/${slug}/releases/assets/${sum.id}`,
            true,
          );
          const match = /^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i.exec(value.trim());
          if (!match || match[2] !== archive || !tar.digest) {
            continue;
          }
          evidence.state =
            tar.digest === `sha256:${match[1].toLowerCase()}`
              ? "verified"
              : "checksum-mismatch";
          if (evidence.state === "verified") {
            evidence.digest = tar.digest;
            item.action =
              "GitHub archive verified. Consumer validation unknown";
          }
        } catch {
          evidence.state = "unavailable";
        }
        break;
      }
    }
    if (
      !["nuget", "pypi", "crates-io", "maven-central"].includes(item.registry)
    ) {
      continue;
    }
    const names = [
      ...(item.workflow_jobs ?? []),
      ...(item.workflow_job_names ?? []),
      ...(!item.workflow_job_names?.length
        ? (item.workflow_callees ?? []).map((s) => s.split(" -> ").at(-1))
        : []),
    ];
    for (const job of release.jobs ?? []) {
      if (
        !job.id ||
        !names.some((n) => {
          const actual = job.name?.toLowerCase().split(" / ");
          const expected = n.toLowerCase().split(" / ");
          if (
            !actual ||
            (actual.length !== expected.length &&
              (expected.length > 1 || item.workflow_job_names?.length))
          ) {
            return false;
          }
          return expected.every((part, i) => {
            const label = actual.at(i - expected.length);
            return (
              label === part ||
              label?.startsWith(`${part} (`) ||
              (actual.length === 1 && label?.replaceAll(" ", "-") === part)
            );
          });
        })
      ) {
        continue;
      }
      if (!["success", "failure"].includes(job.conclusion)) {
        continue;
      }
      const log = await read(`repos/${slug}/actions/jobs/${job.id}/logs`).catch(
        () => "",
      );
      const rejection =
        /OIDC request rejected: HTTP (\d+); codes=invalid-publisher/i.exec(log);
      let method;
      if (item.registry === "pypi" && rejection) {
        method = `OIDC rejected HTTP ${rejection[1]} invalid-publisher${/fallback/i.test(log) ? ", fallback attempted" : ""}`;
      }
      if (
        item.registry === "nuget" &&
        /credential from trusted publishing/i.test(log)
      ) {
        method = "trusted publishing";
      }
      if (
        item.registry === "crates-io" &&
        /No Trusted Publishing config found/i.test(log)
      ) {
        method = "missing trusted publisher during release";
      }
      if (
        item.registry === "maven-central" &&
        /CENTRAL_TOKEN/.test(log) &&
        /Invalid request\. Status: 401|Upload failed[\s\S]*Invalid token/i.test(
          log,
        )
      ) {
        method = "Central credential pair rejected";
      }
      if (!method) {
        continue;
      }
      item.release_evidence ??= {};
      (item.release_evidence.authentication ??= []).push({
        job: job.id,
        method,
      });
      if (method !== "trusted publishing") {
        item.action =
          `${method}. Check current settings and repair credentials or attach the publisher. ${item.state === "published" ? "Do not republish" : ""}`.trim();
      }
    }
  }
  return packages;
}
