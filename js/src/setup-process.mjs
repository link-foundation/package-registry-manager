import {
  approvalDeadline,
  TWO_FACTOR_HINT,
  withFreshLinks,
} from "./approvals.mjs";
import {
  ANSI,
  nodeOptionsWithShim,
  runInteractive,
  writeTtyShim,
} from "./auth-urls.mjs";
import {
  openNativeTab,
  scriptableBrowser,
  closeNativeTab,
  driveNativeSignIn,
} from "./native-browser.mjs";
import { watchNpmApproval } from "./npm-approval.mjs";
import { cachedLockReader, waitForScreenUnlock } from "./session-lock.mjs";

/** A trusted publisher in `npm trust list` output, human-readable or JSON. */
const LISTED_PUBLISHER = /^\s*(?:id|type|file):\s*\S|"(?:id|type|file)"\s*:/m;

/** Whether `npm trust list` output names a trusted publisher. */
export function listsTrustedPublisher(output) {
  return LISTED_PUBLISHER.test(stripAnsi(output));
}

export function stripAnsi(text) {
  return String(text ?? "").replaceAll(ANSI, "");
}

/** Runs a step's command; `extra` is added to that child's environment only. */
export async function runProcess(session, step, mirror, extra) {
  const { command, cwd } = session.prepare(step);
  let env = extra ? { ...process.env, ...extra } : process.env;
  const npm = ["npm", "npx"].includes(command.program);
  if (npm) {
    env = { ...env, ...session.options.npmAuth?.env };
    await session.detectDefaultBrowser();
    session.shim ??= await writeTtyShim();
    env = {
      ...env,
      NODE_OPTIONS: nodeOptionsWithShim(env.NODE_OPTIONS, session.shim.shim),
    };
  }
  const trustCreate = npm && step.id === "attach-trusted-publisher";
  const run = async () => {
    session.approvalInterrupted = false;
    const result = await runInteractive(command, {
      cwd,
      env,
      mirror,
      stopOnLegacyLogin: npm,
      watchStderr: npm || step.id === "trigger-release",
      watchApproval: npm,
      trustCreate,
      onUrl: (url, kind, signal) => session.openLink(url, kind, signal),
    });
    return { ...result, lockInterrupted: session.approvalInterrupted };
  };
  try {
    // npm's links expire after about 5 minutes; ask npm for a fresh one, but
    // only start the window once the Mac is unlocked and can show the prompt.
    const result = await (npm
      ? withFreshLinks(run, {
          log: session.options.log ?? console.log,
          ready: () =>
            waitForScreenUnlock({
              log: session.options.log ?? console.log,
            }),
        })
      : run());
    return result.trustStored ? { ...result, code: 0 } : result;
  } finally {
    if (npm && session.approvalPage) {
      const page = session.approvalPage;
      session.approvalPage = undefined;
      await page.closeApproval?.().catch(() => {
        console.error("Could not release the npm approval tab");
      });
    }
    if (session.nativeTab) {
      await closeNativeTab(session.nativeTab, {
        app: session.options.openWith || session.browserName,
      }).catch(() => {});
      session.nativeTab = undefined;
    }
  }
}

export async function openLink(
  session,
  url,
  kind,
  signal,
  { drive = driveNativeSignIn, openTab = openNativeTab } = {},
) {
  const log = session.options.log ?? console.log;
  log(approvalDeadline(kind));
  if (kind === "approve") {
    log(TWO_FACTOR_HINT);
  }
  const automate = !session.options.openWith && !session.options.noBrowser;
  if (signal?.aborted) {
    return undefined;
  }
  const app = session.options.openWith || session.browserName;
  const onLock = () => {
    session.approvalInterrupted = true;
  };
  if (
    !automate &&
    !session.options.noBrowser &&
    scriptableBrowser(app) &&
    process.platform === "darwin"
  ) {
    const owned = await openTab(url, { app, id: session.nativeTab });
    session.nativeTab = owned ?? session.nativeTab;
    if (owned && !signal?.aborted) {
      return drive(session.nativeTab, { app, signal, log, onLock });
    }
    if (signal?.aborted || session.nativeTab) {
      return undefined;
    }
  }
  try {
    await session.open(url, automate, {
      reuse:
        session.approvalPage === session.automation &&
        Boolean(session.automation),
    });
    session.approvalPage = session.automation;
  } catch {
    console.error("warning: could not open approval link");
    return undefined;
  }
  if (!automate) {
    return undefined;
  }
  if (!session.automation || signal?.aborted) {
    return undefined;
  }
  const formGraceMs = kind === "login" ? 15_000 : 5_000;
  if (!signal) {
    await session.submitPrefilledSignIn({ formGraceMs });
    return undefined;
  }
  const link = new globalThis.AbortController();
  const active = AbortSignal.any([signal, link.signal]);
  const locked = cachedLockReader();
  let waiting;
  const wait = () => {
    waiting ??= waitForScreenUnlock({
      signal: active,
      log,
      locked,
    })
      .then((ms) => {
        if (ms) {
          onLock();
        }
        return ms;
      })
      .finally(() => {
        waiting = undefined;
      });
    return waiting;
  };
  const signIn = session.submitPrefilledSignIn({
    formGraceMs,
    signal: active,
    wait,
    externalPasskey: true, // The approval watcher owns security-key interaction.
  });
  let outcome;
  try {
    outcome = await watchNpmApproval(session.automation, {
      log,
      signal: active,
      wait,
      locked,

      snapshot: session.automation.snapshot
        ? (reason) =>
            session.automation.snapshot({ reason, log, sensitive: true })
        : undefined,
    });
  } finally {
    link.abort();
    await signIn;
  }
  // Both observers have stopped. Navigate the owned slot directly on retry.
  return outcome;
}
