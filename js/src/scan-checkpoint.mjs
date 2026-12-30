import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

// Scope, mode and format version are part of the key so the same directory can
// hold offline and online scans without accidentally reusing either report.
export function checkpointPath(options, slug) {
  if (!options.checkpoint) {
    return undefined;
  }
  const scope = options.org ? "org" : "user";
  const mode = `${options.offline ? "offline" : "online"}${options.verbose ? "-verbose" : ""}`;
  const account = (options.org ?? options.user).toLowerCase();
  const [owner, repository] = slug.toLowerCase().split("/");
  return path.join(
    options.checkpoint,
    `v1-js-${scope}-${account}`,
    mode,
    ...(options.package || options.registries?.length
      ? [
          encodeURIComponent(
            JSON.stringify([options.registries, options.package]),
          ),
        ]
      : []),
    `${owner}--${repository}.json`,
  );
}

export async function readCheckpoint(target, slug, commit, progress) {
  if (!target || !commit) {
    return undefined;
  }
  try {
    const record = JSON.parse(await readFile(target, "utf8"));
    if (
      record?.item?.repository === slug &&
      record.item?.commit === commit &&
      record.item.status === "complete" &&
      record.item.inspection &&
      Array.isArray(record.findings)
    ) {
      return record;
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      progress?.(`${slug} checkpoint is unreadable; rescanning`);
    } else if (error.code !== "ENOENT") {
      throw error;
    }
  }
  return undefined;
}

export async function writeCheckpoint(target, item, findings) {
  if (!target || !item.commit || item.status !== "complete") {
    return;
  }
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(parent, ".writing-"));
  const file = path.join(staging, "checkpoint.json");
  try {
    const inspection = {
      ...item.inspection,
      repository: {
        ...item.inspection.repository,
        root: `https://github.com/${item.repository}`,
      },
    };
    await writeFile(
      file,
      JSON.stringify({ item: { ...item, inspection }, findings }),
      { mode: 0o600 },
    );
    await rename(file, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
