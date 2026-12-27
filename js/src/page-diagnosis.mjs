import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { startTrace } from "browser-commander";

// A page snapshot is written as Links Notation - the same semantic view
// browser-commander records for traces - so a stalled sign-in page can be
// inspected as text instead of a screenshot. Only the visible text is kept.

const REASON = /^[a-z0-9][a-z0-9-]*$/i;

/** Where page snapshots go unless `PRM_DIAGNOSTICS_DIR` names another place. */
export function diagnosticsDirectory(
  env = process.env,
  temporary = os.tmpdir(),
) {
  const configured = env.PRM_DIAGNOSTICS_DIR?.trim();
  return (
    configured || path.join(temporary, "package-registry-manager-diagnostics")
  );
}

function snapshotName(reason, now) {
  const stamp = now.toISOString().replaceAll(":", "-").replaceAll(".", "-");
  return `${stamp}-${reason}.lino`;
}

/**
 * Capture the current page as a Links Notation file containing its visible
 * text, URL and checkpoint metadata. It needs a raw Playwright page because
 * the trace recorder listens to the page's own events; an automation without
 * one simply returns `undefined`.
 *
 * `trace` is injectable so the file naming and options can be tested without
 * a browser.
 */
export async function capturePageLinks(
  page,
  {
    directory = diagnosticsDirectory(),
    reason = "page",
    log = console.error,
    sensitive = false,
    now = new Date(),
  } = {},
  { trace = startTrace } = {},
) {
  // Trace bundles include navigation events and cannot safely capture one-time links.
  if (sensitive) {
    return undefined;
  }
  if (typeof page?.evaluate !== "function" || typeof page?.on !== "function") {
    return undefined;
  }
  const safe = REASON.test(reason) ? reason : "page";
  const file = path.join(directory, snapshotName(safe, now));
  const bundle = path.join(
    directory,
    "bundles",
    snapshotName(safe, now).slice(0, -5),
  );
  let running;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    running = await trace({
      page,
      output: bundle,
      mode: "checkpoints",
      initialCheckpoint: safe,
      screenshots: false,
      events: false,
      network: false,
      dom: { mutations: false },
      links: {
        output: file,
        include: ["trace", "checkpoints"],
        dom: "text",
      },
    });
    const stopped = await running.stop();
    const written = stopped?.links ?? running.links ?? file;
    log(`  Saved a Links Notation view of the page to ${written}`);
    return written;
  } catch (error) {
    log(
      `  Could not capture a Links Notation view of the page: ${error.message}`,
    );
    await running?.stop?.({ discard: true }).catch(() => {});
    return undefined;
  }
}
