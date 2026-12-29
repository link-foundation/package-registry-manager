import { waitForCompletion } from "./browser-completion.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import nugetPage from "./nuget-page.mjs";
import {
  nugetTargets,
  memoryReady,
  nugetPolicyState,
  nugetWorkflowIdentity,
} from "./nuget-policy.mjs";
import { githubServices } from "./github.mjs";
import { offerSignInImport, signInDomains } from "./sign-in-import.mjs";

const URL = "https://www.nuget.org/account/TrustedPublishing";

/** Account names are explicit configuration; GitHub immutable IDs are read fresh. */
export async function nugetSetupPolicy(session, github) {
  const config = JSON.parse(
    await readFile(
      path.join(session.options.repository, ".package-registry-manager.json"),
      "utf8",
    ).catch((error) => {
      if (error.code === "ENOENT") {
        return "{}";
      }
      throw error;
    }),
  );
  const publisher = session.plan.trusted_publisher;
  const settings = config.nuget ?? {};
  if (!publisher) {
    throw new Error(
      "NuGet requires an explicit GitHub repository and workflow",
    );
  }
  const repository = await github.rest.request(
    `/repos/${publisher.organization}/${publisher.repository}`,
  );
  if (!config.nuget) {
    return {
      expected: {
        suggest: true,
        package_ids: [session.plan.package.name],
        version:
          session.plan.package.latest_version ?? session.plan.package.version,
      },
      route: "auto",
    };
  }
  const targets = nugetTargets(
    {
      ...(session.plan.package.nuget_logins?.length
        ? publisher
        : nugetWorkflowIdentity(publisher, session.plan.package)),
      owner_id: String(repository.owner.id),
      repository_id: String(repository.id),
    },
    settings,
    session.plan.package,
  );
  return {
    expected: targets[0],
    targets,
    route: settings.sign_in_route ?? "work",
  };
}

/** Discover before creation, verify signed-in identity, and read server state again. */
export async function configureNuget(session) {
  const github = session.options.github ?? githubServices(session.options);
  const {
    expected,
    targets = [expected],
    route,
  } = await nugetSetupPolicy(session, github);
  session.options.nugetReady = false;
  for (const target of targets) {
    await configureTarget(session, github, target, route);
  }
}

async function configureTarget(session, github, expected, route) {
  session.options.domains = signInDomains("nuget", route);
  session.options.signInRoute = route;
  const script = (create = false) =>
    `(${nugetPage.toString()})(${JSON.stringify(expected)},${create},${JSON.stringify(session.options.microsoftAccount ?? process.env.PRM_MICROSOFT_ACCOUNT ?? "")})`;
  const inspect = async (refresh = false) => {
    const page = await session.visiblePage();
    await page.goto(URL, { refresh });
    return waitForCompletion(
      session,
      () => page.evaluate(script()),
      (s) => s.ready || !s.username || s.error,
      "Waiting for the NuGet policy page.",
    );
  };
  let snapshot = await inspect();
  if (!snapshot.username) {
    await offerSignInImport(session, session.options.domains, async () => {
      snapshot = await inspect(true);
      return expected.suggest
        ? Boolean(snapshot.username)
        : snapshot.username?.toLowerCase() === expected.username.toLowerCase();
    });
  }
  if (!snapshot.username) {
    if (!session.automation && !session.submitPrefilledSignIn) {
      await session.prompt(
        "Complete NuGet sign-in in the manual browser, then press Enter...",
      );
      snapshot = await inspect();
    } else {
      const page = session.automation ?? (await session.visiblePage());
      let announced = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        snapshot = await waitForCompletion(
          session,
          async () => {
            const state = await page.evaluate(script());
            if (state.persistence && !session.persistenceAnnounced) {
              session.persistenceAnnounced = true;
              (session.options.log ?? console.error)(
                "Choose No to avoid extending Microsoft sign-in.",
              );
            }
            if (state.mfa && !announced) {
              announced = true;
              (session.options.log ?? console.error)(
                "Complete Microsoft verification in the browser. Do not send codes to the CLI.",
              );
            }
            return state;
          },
          (s) =>
            s.error ||
            (s.username &&
              (s.ready ||
                (!expected.suggest &&
                  s.username.toLowerCase() !==
                    expected.username.toLowerCase()))),
          "Complete NuGet authentication in the browser.",
          () => session.submitPrefilledSignIn?.({ formGraceMs: 5000 }),
        );
        if (!snapshot.rejected || attempt === 1) {
          break;
        }
        session.options.signal?.throwIfAborted();
        (session.options.log ?? console.error)(
          "Sign-in rejected. Checking NuGet once. Choose a different method if prompted.",
        );
        session.signInState = { signInStrategy: { skipPasskey: true } };
        snapshot = await inspect(true);
        if (snapshot.username || snapshot.error) {
          break;
        }
      }
    }
  }
  if (snapshot.rejected || snapshot.error?.startsWith("Sign-in throttled")) {
    throw new Error(snapshot.error);
  }
  if (expected.suggest) {
    const suggestion = snapshot.suggestion;
    if (snapshot.eligible_owners?.length > 1) {
      throw new Error(
        `Eligible NuGet package owners for ${expected.package_ids[0]}: ${JSON.stringify(snapshot.eligible_owners)}. Choose package_owner in .package-registry-manager.json under nuget.policies and resume setup with the same signed-in profile. No changes made.`,
      );
    }
    throw new Error(
      suggestion
        ? `Review .package-registry-manager.json nuget settings for the signed-in profile (username in the Gallery account menu): ${JSON.stringify({ ...suggestion, username: "<signed-in NuGet profile>" })}. No changes made.`
        : "No unique package owner verified. Configure nuget.username and package_owner explicitly. No changes made.",
    );
  }
  if (session.options.verbose) {
    console.error(
      JSON.stringify({
        native_sign_in: {
          state:
            snapshot.username?.toLowerCase() === expected.username.toLowerCase()
              ? "signed-in"
              : "wrong-account",
        },
      }),
    );
  }
  if (
    !snapshot.ready ||
    snapshot.username?.toLowerCase() !== expected.username.toLowerCase()
  ) {
    throw new Error(
      "signed-in NuGet profile differs from the configured identity; policy was not changed",
    );
  }
  let policyChanged = false;
  let state = nugetPolicyState(snapshot.policies, expected, snapshot.username);
  if (
    ["missing-or-mismatched", "scope-mismatch", "shadowed"].includes(
      state.status,
    )
  ) {
    await session.waitForScreenUnlock?.();
    session.options.signal?.throwIfAborted();
    const submitted = await session.automation.evaluate(script(true));
    if (!submitted.submitted || submitted.error) {
      throw new Error(
        `NuGet policy was not saved: ${submitted.error ?? "unsupported page"}`,
      );
    }
    const pending = await waitForCompletion(
      session,
      () => session.automation.evaluate(script()),
      (s) => s.error || !s.pending,
      "Waiting for NuGet policy confirmation.",
    );
    if (pending.error) {
      throw new Error(`NuGet policy save failed: ${pending.error}`);
    }
    snapshot = await inspect(true);
    policyChanged = true;
    state = nugetPolicyState(snapshot.policies, expected, snapshot.username);
  }
  console.log(JSON.stringify({ nuget_policy: state }));
  if (!state.ready_for_publish) {
    throw new Error(
      `NuGet policy is ${state.status}; confirm the repository binding and renew expired activation in NuGet Trusted Publishing before retrying`,
    );
  }
  if (!state.verified) {
    const previous = session.refreshActivation;
    session.refreshActivation = async () => {
      await previous?.();
      const fresh = await inspect(true);
      const activation = nugetPolicyState(
        fresh.policies,
        expected,
        fresh.username,
      );
      console.log(JSON.stringify({ nuget_policy: activation }));
      if (!activation.verified) {
        throw new Error(
          "NuGet permanent activation remains unverified after publication",
        );
      }
    };
  }
  const scope = {
    repo: `${expected.organization}/${expected.repository}`,
    ...(expected.environment ? { environment: expected.environment } : {}),
  };
  const variable = await github
    .variables(scope)
    .ensure("NUGET_USER", expected.username);
  if (
    !variable.verified ||
    !variable.effective?.length ||
    variable.effective.some((value) => value.value !== expected.username)
  ) {
    throw new Error("effective NUGET_USER readback did not verify the profile");
  }
  if (scope.repo.toLowerCase() === "linksplatform/memory") {
    session.options.nugetReady = memoryReady(snapshot, expected);
  }
  session.verifiedNugetWorkflows ??= new Set();
  session.verifiedNugetWorkflows.add(expected.workflow);
  session.nugetEvidence = {
    policy: state,
    variable,
    policy_changed: policyChanged,
  };
  if (policyChanged || variable.changed) {
    session.recordRecoveryChange();
  }
  session.conditions.delete("trust-missing");
  console.log(
    "NuGet policy and effective NUGET_USER verified; preflight readiness is unknown. Authentication exchange, PackageVerify, actual push and public consumer validation remain separate CI gates. Existing fallback secrets are retained.",
  );
}
