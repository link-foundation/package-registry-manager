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
import { closeNativeTab, driveNativeSignIn } from "./native-browser.mjs";
import { watchNpmApproval } from "./npm-approval.mjs";
import { waitForScreenUnlock } from "./session-lock.mjs";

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
    await session.detectDefaultBrowser();
    session.shim ??= await writeTtyShim();
    env = {
      ...env,
      NODE_OPTIONS: nodeOptionsWithShim(env.NODE_OPTIONS, session.shim.shim),
    };
  }
  const trustCreate = npm && step.id === "attach-trusted-publisher";
  const run = () =>
    runInteractive(command, {
      cwd,
      env,
      mirror,
      stopOnLegacyLogin: npm,
      watchStderr: npm || step.id === "trigger-release",
      watchApproval: npm,
      trustCreate,
      onUrl: (url, kind, signal) => session.openLink(url, kind, signal),
    });
  // npm's links expire after about 5 minutes; ask npm for a fresh one, but
  // only start the window once the Mac is unlocked and can show the prompt.
  const result = await (npm
    ? withFreshLinks(run, {
        log: session.options.log ?? console.log,
        ready: () =>
          waitForScreenUnlock({
            log: session.options.log ?? console.log,
            focus: () => session.activateBrowser?.(),
          }),
      })
    : run());
  return result.trustStored ? { ...result, code: 0 } : result;
}

export async function openLink(
  session,
  url,
  kind,
  signal,
  { drive = driveNativeSignIn, closeTab = closeNativeTab } = {},
) {
  const log = session.options.log ?? console.log;
  log(approvalDeadline(kind));
  if (kind === "approve") {
    log(TWO_FACTOR_HINT);
  }
  const automate = !session.options.openWith && !session.options.noBrowser;
  if (automate && signal?.aborted) {
    return undefined;
  }
  try {
    await session.open(url, automate);
  } catch {
    console.error("warning: could not open approval link");
    return undefined;
  }
  if (!automate) {
    // The maintainer's own browser already holds the sign-in: read its page,
    // press Sign In once the saved password is filled, and press the security
    // key button so the only manual step is the Touch ID touch Chrome asks
    // for. An expired link is reported so the run asks npm for a fresh one.
    const app = session.options.openWith || session.browserName;
    // Close the tab whether the sign-in succeeded, failed, or threw: the
    // maintainer's browser must not keep an npm tab from every attempt.
    try {
      return await drive(url, { app, signal, log });
    } finally {
      await closeTab(url, { app }).catch(() => {});
    }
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
  const signIn = session.submitPrefilledSignIn({
    formGraceMs,
    signal: active,
    registry: undefined, // The approval watcher owns security-key interaction.
  });
  let outcome;
  try {
    outcome = await watchNpmApproval(session.automation, {
      log,
      signal: active,
      focus: () => session.activateBrowser?.(),
      snapshot: session.automation.snapshot
        ? (reason) =>
            session.automation.snapshot({ reason, log, sensitive: true })
        : undefined,
    });
  } finally {
    link.abort();
    await signIn;
  }
  // An expired or failed link is retried with a fresh one; close its tab so
  // the retries do not pile up one npm tab per attempt.
  if (outcome) {
    await session.closeSignInPage?.();
  }
  return outcome;
}
