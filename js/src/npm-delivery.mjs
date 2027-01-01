import { BrowserAttachError } from "./registry-target.mjs";
import { ApprovalOpenFailure } from "./approvals.mjs";
import { probePackage } from "./registry-state.mjs";

function sanitized(error) {
  if (error instanceof BrowserAttachError) {
    return error.message;
  }
  const message = String(error?.message);
  if (/closed|disconnected|detached|target/i.test(message)) {
    return "target closed or disconnected";
  }
  if (/timeout|timed out/i.test(message)) {
    return "navigation timed out";
  }
  return "navigation unverified";
}

export async function deliverApproval(
  session,
  url,
  automate,
  signal,
  deadline,
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) {
      return;
    }
    if (Date.now() >= deadline) {
      return new ApprovalOpenFailure("link expired");
    }
    try {
      await session.open(url, automate, {
        approval: true,
        reuse:
          Boolean(session.automation) &&
          session.approvalPage === session.automation,
      });
      session.approvalPage = session.automation;
      return;
    } catch (error) {
      if (signal?.aborted) {
        return;
      }
      if (!automate) {
        return new ApprovalOpenFailure(sanitized(error));
      }
      const prior = session.automation;
      session.automation = null;
      session.approvalPage = undefined;
      await prior?.closeApproval?.().catch(() => {});
      await prior?.close?.().catch(() => {});
      if (attempt) {
        return new ApprovalOpenFailure(sanitized(error));
      }
      session.options.log?.(
        "Approval target unavailable. Reconnecting once for the same link.",
      );
    }
  }
}

// Read the live document, not a cached adapter URL or a restored login tab.
export async function verifyNavigation(page, url, response) {
  if (response?.ok?.() === false) {
    throw new Error("navigation failed");
  }
  const requested = new URL(url);
  for (let i = 0; i < 10; i++) {
    if (page.closed?.()) {
      throw new Error("target closed");
    }
    const href = await page.evaluate("location.href").catch(() => null);
    if (typeof href === "string" && URL.canParse(href)) {
      const actual = new URL(href);
      if (
        actual.username ||
        actual.password ||
        actual.hash ||
        requested.username ||
        requested.password ||
        requested.hash ||
        [actual, requested].some(
          (u) =>
            u.pathname === "/login" && u.searchParams.getAll("next").length > 1,
        )
      ) {
        throw new Error("navigation unverified");
      }
      const next =
        requested.pathname === "/login"
          ? requested.searchParams.getAll("next")
          : [requested.pathname + requested.search];
      const destination = actual.searchParams.getAll("next");
      if (
        (requested.protocol === "https:" &&
          requested.hostname === "www.npmjs.com" &&
          actual.origin === requested.origin &&
          actual.pathname === "/escalate/webauthn" &&
          next.length === 1 &&
          /^\/[^/]/.test(next[0]) &&
          destination.length === 1 &&
          destination[0] === next[0]) ||
        actual.href === requested.href ||
        (actual.origin === requested.origin &&
          requested.pathname === "/login" &&
          requested.searchParams.get("next") ===
            actual.pathname + actual.search) ||
        (actual.origin === requested.origin &&
          actual.pathname === "/login" &&
          actual.searchParams.get("next") ===
            requested.pathname + requested.search)
      ) {
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("navigation unverified");
}

export function noPublishers(stdout) {
  return (
    /^\s*\[\s*\]\s*$/.test(stdout) ||
    (/^\s*No (?:trust configurations found for package|(?:trusted )?publishers?\b)/im.test(
      stdout,
    ) &&
      !/^\s*(?:id|type|repository|file):/im.test(stdout))
  );
}

export async function beforeWriteRetry(session, step) {
  if (step.id === "stage-publish") {
    throw new Error(
      "Check npm stage list before resuming. No second upload attempted.",
    );
  }
  if (step.id === "first-publish") {
    const item = session.plan.package;
    const version = session.values.version ?? item.version;
    const state = await (session.options.probePackage ?? probePackage)(
      { ...item, version },
      { ...session.options, probeReads: undefined },
    );
    if (
      !version ||
      state.exists !== false ||
      state.manifest_version_exists !== false
    ) {
      throw new Error(
        "npm may already have accepted the package. Verify the exact registry version and integrity before resuming. Publish was not repeated.",
      );
    }
  } else if (step.id === "attach-trusted-publisher") {
    const list = session.plan.steps.find(
      (s) => s.id === "verify-trusted-publisher",
    );
    const result = list && (await session.runProcess(list, false));
    if (result?.code !== 0 || !noPublishers(result.stdout)) {
      throw new Error(
        "Check npm trust list before resuming. The publisher write was not repeated.",
      );
    }
  }
}
