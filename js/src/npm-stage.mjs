import { setTimeout as sleep } from "node:timers/promises";
import { rememberStage } from "./npm-stage-receipt.mjs";
import { pendingStage } from "./registry-state.mjs";
import { execFileSync } from "node:child_process";
import { checkRelease } from "./npm-release-checks.mjs";
import { artifactDigest } from "./npm-artifact.mjs";

export function staging(item) {
  return item.registry === "npm" && process.env.PRM_NPM_STAGE === item.name;
}
export function bootstrapSteps(steps, item, stage = staging(item)) {
  const index = steps.findIndex((s) => s.id === "sign-in");
  if (!stage) {
    if (item.release_prerequisites?.length) {
      steps.splice(index, 0, {
        id: "check-release-tests",
        kind: "check",
        when: "package-missing",
        title: "Require passing release checks at the reviewed SHA",
        description:
          "Prepare the workflow and repository settings now. A public upload requires passing release jobs. Publisher registration requires a live package.",
      });
    }
    return steps;
  }
  const publish = steps.find((s) => s.id === "first-publish");
  publish.id = "stage-publish";
  publish.title =
    "Stage for review only. npm creates a public 0.0.0-stage placeholder";
  publish.description =
    "The candidate remains unpublished. No approval or release retry. Validate a new publisher by a successful trusted publish within two days or recreate it.";
  publish.command.args.unshift("stage");
  steps.splice(index, 0, {
    id: "check-stage-pin",
    kind: "check",
    when: "package-missing",
    title: "Check the reviewed staging revision",
    description: "Require PRM_REVIEWED_NPM_BUILD, PRM_NPM_ACTOR and npm 12.",
  });
  steps.splice(steps.indexOf(publish) + 1, 0, {
    id: "verify-stage",
    kind: "check",
    title: "Read back the authenticated pending stage",
    description: publish.description,
  });
  return steps.filter(
    (s) =>
      ![
        "wait-for-registry",
        "inspect-release-run",
        "read-release-failure",
        "rerun-release",
        "audit-token-secrets",
        "confirm-oidc-cleanup",
        "delete-token-secret",
        "trigger-release",
        "find-release-run",
        "watch-release",
        "verify-oidc-release",
        "confirm-provenance",
      ].includes(s.id),
  );
}
export function guardRelease(session) {
  const { plan, values } = session;
  const reason = checkRelease({
    item: plan.package,
    root: plan.repository.root,
    worktree: values.worktree,
    workflow: plan.trusted_publisher?.workflow,
    slug: `${plan.repository.github_owner}/${plan.repository.github_repository}`,
  });
  if (reason) {
    throw new Error(reason);
  }
}
export function stagePin(session) {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: session.values.worktree,
    encoding: "utf8",
  }).trim();
  if (
    !staging(session.plan.package) ||
    !session.values.worktree ||
    !process.env.PRM_NPM_ACTOR ||
    sha !== process.env.PRM_REVIEWED_NPM_BUILD
  ) {
    throw new Error(
      "Staging requires the exact package, reviewed SHA and expected npm actor.",
    );
  }
}
export async function stageRequest(session, step, wait = sleep) {
  const item = session.plan.package,
    actor = process.env.PRM_NPM_ACTOR;
  const read = async (args) => {
    const result = await session.capture({
      id: "stage-read",
      command: { program: "npm", args },
    });
    if (result.code !== 0) {
      throw new Error("Authenticated npm staging check failed");
    }
    return result.stdout.trim();
  };
  if (
    !staging(item) ||
    !actor ||
    !session.stageTwoFactor ||
    (await read(["whoami"])) !== actor ||
    !(Number.parseInt(await read(["--version"]), 10) >= 12)
  ) {
    throw new Error(
      "Staging requires npm 12, a matching npm actor and verified 2FA.",
    );
  }
  const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
  let pending;
  let canSubmit = step.id === "stage-publish" && !session.resumeStage;
  for (let attempt = 0; ; attempt++) {
    pending = pendingStage(
      JSON.parse(await read(["stage", "list", item.name, "--json"])),
      item,
      actor,
      session.packShasum,
    );
    if (pending && canSubmit && session.values?.worktree) {
      // Adopt a matching stage created before receipts were supported.
      stagePin(session);
      await rememberStage(session);
    }
    if (pending !== "validating") {
      break;
    }
    canSubmit = false;
    if (attempt === delays.length) {
      throw new Error(
        "npm is still validating. Repeat setup with the same inputs to resume verification.",
      );
    }
    const delay = delays[attempt];
    session.log(
      `npm is validating the stage. Checking again in ${delay / 1000}s.`,
    );
    await wait(delay);
  }
  if (!canSubmit) {
    if (!pending) {
      throw new Error(
        "Pending stage unverified. Inspect npm stage list before resuming.",
      );
    }
    session.pendingStage = true;
    item.version_state = "pending-review";
    session.log(
      "Pending review only. Do not approve a failing build. Validate any new trusted publisher within two days by a successful trusted publish or recreate it.",
    );
    return;
  }
  if (pending) {
    return;
  }
  if (session.stagePlaceholder) {
    throw new Error(
      "Placeholder without a verified pending review. No upload attempted.",
    );
  }
  stagePin(session);
  if (!session.packDigest) {
    throw new Error("Missing pack integrity");
  }
  await artifactDigest(session.values.tarball, session.packDigest);
  await rememberStage(session);
  const result = await session.runProcess(step, true);
  if (result.code !== 0) {
    throw new Error(
      "Stage submission uncertain. Resume by checking the authenticated stage list.",
    );
  }
}
