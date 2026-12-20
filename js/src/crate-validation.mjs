import { lstat, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

async function readLock(file) {
  try {
    if (!(await lstat(file)).isFile()) {
      throw new Error(`Expected a regular file at ${file}`);
    }
    return await readFile(file);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Cargo resolves workspace dependencies even for a dry run. Undo only its lockfile update. */
export async function validateCrate(session, step) {
  const located = await session.capture({
    ...step,
    command: {
      program: "cargo",
      args: ["locate-project", "--workspace", "--message-format", "plain"],
    },
  });
  if (located.code !== 0) {
    return located;
  }
  const manifest = await realpath(String(located.stdout).trim());
  const relative = path.relative(
    await realpath(session.options.repository),
    manifest,
  );
  if (
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    path.basename(manifest) !== "Cargo.toml"
  ) {
    throw new Error("Cargo workspace manifest is outside the repository");
  }
  const lock = path.join(path.dirname(manifest), "Cargo.lock");
  const original = await readLock(lock);
  try {
    return await session.capture(step);
  } finally {
    const current = await readLock(lock);
    if (original && !current?.equals(original)) {
      await writeFile(lock, original);
    } else if (!original && current) {
      await unlink(lock);
    }
  }
}
