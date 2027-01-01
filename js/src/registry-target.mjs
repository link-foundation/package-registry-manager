import { readFile, writeFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";

async function target(context, tab) {
  const client = await context.newCDPSession(tab);
  try {
    return (await client.send("Target.getTargetInfo")).targetInfo;
  } finally {
    await client.detach();
  }
}

export function registryLocation(current, origin) {
  if (!current || current.startsWith("chrome-error:")) {
    return true;
  }
  if (!URL.canParse(current)) {
    return false;
  }
  const actual = new URL(current).origin;
  if (actual === origin) {
    return true;
  }
  if (origin === "https://www.nuget.org") {
    return [
      "https://login.microsoftonline.com",
      "https://login.live.com",
      "https://login.microsoft.com",
    ].includes(actual);
  }
  if (
    origin === "https://central.sonatype.com" &&
    actual === "https://identity.sonatype.com"
  ) {
    return true;
  }
  return (
    actual === "https://github.com" &&
    !["https://www.npmjs.com", "https://npmjs.com"].includes(origin)
  );
}

// Journal only opaque target IDs and the initial public origin inside PRM's dedicated profile. Never infer
// ownership from a URL, a restored page or the order of page events.
export async function reapTargets(context, profile) {
  if (!profile || !context.newCDPSession) {
    return;
  }
  for (const file of await readdir(profile).catch(() => [])) {
    const match = /^\.prm-target-(\d+)-([a-f0-9]+)$/i.exec(file);
    if (!match) {
      continue;
    }
    try {
      process.kill(Number(match[1]), 0);
      continue;
    } catch (error) {
      if (error.code !== "ESRCH") {
        continue;
      }
    }
    const record = path.join(profile, file);
    const [id, origin] = (await readFile(record, "utf8").catch(() => "")).split(
      "\n",
    );
    if (id !== match[2]) {
      continue;
    }
    for (const tab of context.pages()) {
      if (
        (await target(context, tab).catch(() => null))?.targetId === match[2] &&
        registryLocation(tab.url?.(), origin)
      ) {
        await tab.close();
      }
    }
    await unlink(record).catch(() => {});
  }
}

export async function registryTarget(context, url, profile, browser) {
  const source = context.pages().find((tab) => !tab.isClosed?.());
  if ((!source && !browser) || !context.newCDPSession) {
    throw new Error("Background browser targets are unavailable");
  }
  const client = source
    ? await context.newCDPSession(source)
    : await browser.newBrowserCDPSession();
  let targetId, record;
  const forget = async () => {
    if (record) {
      await unlink(record).catch(() => {});
    }
  };
  try {
    const targetInfo = source
      ? (await client.send("Target.getTargetInfo")).targetInfo
      : {};
    ({ targetId } = await client.send("Target.createTarget", {
      url,
      background: true,
      browserContextId: targetInfo.browserContextId,
    }));
    if (!targetId) {
      throw new Error("Browser did not return a target ID");
    }
    if (profile && /^[a-f0-9]+$/i.test(targetId)) {
      record = path.join(profile, `.prm-target-${process.pid}-${targetId}`);
      await writeFile(record, `${targetId}\n${new URL(url).origin}`, {
        mode: 0o600,
        flag: "wx",
      });
    }
    const matches = async (tab) =>
      tab !== source &&
      (await target(context, tab).catch(() => null))?.targetId === targetId;
    let listener, timer, page;
    const pending = new Promise((resolve) => {
      listener = async (tab) => {
        if (await matches(tab)) {
          resolve(tab);
        }
      };
      context.on?.("page", listener);
      timer = setTimeout(() => resolve(null), 10000);
    });
    try {
      for (const tab of context.pages()) {
        if (await matches(tab)) {
          page = tab;
          break;
        }
      }
      page ??= context.on
        ? await pending
        : await context.waitForEvent?.("page", {
            predicate: matches,
            timeout: 10000,
          });
    } finally {
      clearTimeout(timer);
      context.off?.("page", listener);
    }
    if (!page) {
      throw new Error("Browser target was not attached");
    }
    await page.waitForLoadState?.("domcontentloaded", { timeout: 10000 });
    if (
      page.url().startsWith("chrome-error:") &&
      new URL(url).origin !== "https://central.sonatype.com"
    ) {
      throw new Error("Registry navigation failed");
    }
    page.once?.("close", forget);
    return { page, forget };
  } catch (error) {
    if (targetId) {
      await client
        .send("Target.closeTarget", { targetId })
        .then(forget)
        .catch(() => {});
    }
    throw error;
  } finally {
    await client.detach();
  }
}

export class BrowserAttachError extends Error {
  constructor(error, connected) {
    // Playwright errors and their call logs can contain the entire endpoint.
    const unsupported =
      /Browser\.setDownloadBehavior|browser context management is not supported/i.test(
        error?.message,
      );
    super(
      unsupported
        ? "Browser context management is unsupported"
        : connected
          ? "Could not attach registry browser"
          : "Could not connect to the running browser",
    );
  }
}

// Browser Commander's generic connector creates a blank page for empty contexts.
// Connect directly so even the first target has a destination and an owner.
export async function attachRegistryBrowser({ wsEndpoint, destination }) {
  const { chromium } = await import("playwright");
  let browser;
  try {
    browser = await chromium.connectOverCDP(wsEndpoint, {
      timeout: 10000,
      noDefaults: true,
    });
  } catch (error) {
    throw new BrowserAttachError(error, false);
  }
  const detach = () => browser.close();
  try {
    const context = browser.contexts()[0];
    const existing =
      context
        .pages()
        .find((tab) => tab.url() && !tab.url().startsWith("about:blank")) ??
      context.pages()[0];
    if (existing) {
      return { page: existing, detach };
    }
    const created = await registryTarget(
      context,
      destination,
      undefined,
      browser,
    );
    return { ...created, created: true, detach };
  } catch (error) {
    await detach().catch(() => {});
    throw new BrowserAttachError(error, true);
  }
}
