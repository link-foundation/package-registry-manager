import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultBrowserProfile } from "./profile.mjs";

// Both CLIs key the expected archive checksum by the exact reviewed inputs.
// A receipt can suppress an upload, never authorize a publisher change.
function receiptPath(session) {
  const { repository, package: item, trusted_publisher } = session.plan;
  const key = [
    repository.root,
    repository.github_owner,
    repository.github_repository,
    trusted_publisher?.workflow,
    trusted_publisher?.environment,
    item.manifest,
    item.name,
    item.version,
    process.env.PRM_NPM_ACTOR,
    process.env.PRM_REVIEWED_NPM_BUILD,
  ];
  const id = createHash("sha256")
    .update(JSON.stringify(key))
    .digest("base64url");
  const file = path.join(
    session.options.stateDirectory ?? path.dirname(defaultBrowserProfile()),
    "npm-stages",
    id,
  );
  if (session.options.verbose) {
    console.error(`npm stage receipt: ${file}`);
  }
  return file;
}

function checkedSum(sum) {
  if (!/^[a-f0-9]{40}$/.test(sum)) {
    throw new Error("Invalid npm stage archive checksum");
  }
  return sum;
}

export async function resumeStage(session) {
  const file = receiptPath(session);
  try {
    session.packShasum = checkedSum(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  session.resumeStage = true;
  session.log(
    "Resuming npm stage verification without rebuilding or uploading.",
  );
}

export async function rememberStage(session) {
  const file = receiptPath(session);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, checkedSum(session.packShasum), {
    flag: "wx",
    mode: 0o600,
  });
}
