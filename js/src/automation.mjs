import { registryTarget, reapTargets } from "./registry-target.mjs";
import os from "node:os";
import { cp, mkdtemp, symlink, writeFile, rm } from "node:fs/promises";
import path from "node:path";

import {
  attachViaExtension,
  connectBrowser,
  EXTENSION_DIRECTORY,
  launchRealBrowser,
  launchWebDriver,
  resolveLaunchExecutable,
  findBrowserSource,
} from "browser-commander";

import { connectWebDriverAutomation } from "./webdriver-automation.mjs";
import {
  configuredCdpPort,
  forgetEndpoint,
  isNpmPage,
  rememberEndpoint,
  runningEndpoint,
} from "./browser-cdp.mjs";
import { assertDedicatedProfile } from "./browser-catalogue.mjs";

import { snapshotBrowser } from "./browser-options.mjs";
import { capturePageLinks } from "./page-diagnosis.mjs";
import { cachedPageResult } from "./page-cache.mjs";
import { defaultBrowserProfile, ensureProfileIgnored } from "./profile.mjs";
import { IMPORT_CHOICES, migrationFor } from "./sign-in-import.mjs";

/** How long `--browser-attach extension` waits for the extension to connect. */
export const EXTENSION_TIMEOUT_MS = 300_000;

/** Where the companion extension is written for Chrome's "Load unpacked". */
export function relayExtensionDirectory() {
  return path.join(path.dirname(defaultBrowserProfile()), "relay-extension");
}

/**
 * The `launchRealBrowser` options for the automated browser: the dedicated
 * profile by default, optionally seeded from a real profile, or a temporary
 * snapshot of the user's own profile with `--browser-attach snapshot`. With
 * the `domains` import scope only the cookies of `domains`, the registry's
 * sign-in domains, are imported.
 */
export function launchOptions(
  browser,
  profile,
  verbose = false,
  domains = [],
  headless = false,
) {
  const options = {
    engine:
      findBrowserSource(browser.channel)?.controlProtocol === "cdp"
        ? "playwright"
        : "selenium",
    channel: browser.channel,
    headless,
    verbose,
  };
  if (findBrowserSource(browser.channel)?.family === "safari") {
    return {
      ...options,
      headless: false,
      driverPath: browser.executable ?? undefined,
    };
  }
  if (browser.executable) {
    options.executablePath = browser.executable;
  }
  const restrictions = [...browser.restrictions];
  if (!headless && !restrictions.includes("start-maximized")) {
    restrictions.push("start-maximized");
  }
  if (restrictions.length > 0) {
    options.restrictions = restrictions;
  }
  const chromium =
    findBrowserSource(browser.channel)?.controlProtocol === "cdp";
  if (chromium) {
    options.disableFeatures = ["ChromeWhatsNewUI", "PromotionalTabs"];
    const preferences = JSON.parse(JSON.stringify(browser.preferences));
    preferences.browser ??= {};
    preferences.browser.split_view_drag_and_drop_enabled ??= false;
    options.preferences = preferences;
  } else if (Object.keys(browser.preferences).length > 0) {
    options.preferences = browser.preferences;
  }
  if (browser.attach?.mode === "snapshot") {
    options.attach = {
      mode: "snapshot",
      browser: snapshotBrowser(browser.channel),
      profile: browser.attach.profile ?? "Default",
    };
    return options;
  }
  options.userDataDir = profile;
  // `default` and `auto` are resolved to an installed browser before launch.
  if (browser.import && !IMPORT_CHOICES.includes(browser.import.browser)) {
    options.migrateFrom = migrationFor(
      browser.import,
      browser.importScope ?? "full",
      domains,
    );
  }
  return options;
}

/** The instructions printed while waiting for the companion extension. */
export function extensionInstructions(directory) {
  return [
    `Waiting up to ${EXTENSION_TIMEOUT_MS / 60_000} minutes for the Browser Commander extension in your own browser.`,
    'If it is not installed, open chrome://extensions, turn on Developer mode, click "Load unpacked", and choose:',
    `  ${directory}`,
  ].join("\n");
}

/**
 * Whether a context page is the page the caller is working with. Playwright
 * can hand back a different wrapper for the same tab, so compare the URL too;
 * closing the working page would abort the flow with “Target page, context or
 * browser has been closed”.
 */
export function isSamePage(candidate, page) {
  if (candidate === page) {
    return true;
  }
  try {
    const url = typeof page?.url === "function" ? page.url() : "";
    // Every blank tab has the same URL, so a URL match would keep restored
    // about:blank tabs forever. Only use the URL fallback once a page has a
    // real address.
    return Boolean(url) && url !== "about:blank" && candidate?.url?.() === url;
  } catch {
    return false;
  }
}

/**
 * Closes every tab in the automated context except the working page. A
 * persistent profile can restore earlier tabs, and each restored about:blank
 * would otherwise accumulate across runs.
 */
export async function closeExtraPages(page) {
  const pages = [...(page?.context?.()?.pages?.() ?? [])];
  const hasWorkingPage = pages.includes(page);
  let kept = false;
  let closed = 0;
  for (const candidate of pages) {
    if (
      !kept &&
      candidate.url?.() !== "about:blank" &&
      (hasWorkingPage ? candidate === page : isSamePage(candidate, page))
    ) {
      kept = true;
      continue;
    }
    try {
      await candidate.close();
      closed += 1;
    } catch {
      // A tab can close itself while this loop runs; keep the working page.
    }
  }
  return closed;
}

async function reuseNpmPage(foreground) {
  const pages = foreground.context().pages();
  const npmPages = pages.filter((page) => isNpmPage(page.url()));
  const working = npmPages.includes(foreground)
    ? foreground
    : (npmPages[0] ?? foreground);
  // The caller closes the other tabs after choosing the one to keep.
  await working.bringToFront?.().catch(() => {});
  return working;
}

/**
 * Maximizes the visible Chromium window through CDP. A profile that saved a
 * small window placement ignores the launch switch, so set the bounds after
 * the browser is ready.
 */
export async function maximizeWindow(page) {
  const client = await page?.context?.()?.newCDPSession?.(page);
  if (!client) {
    return false;
  }
  try {
    const { windowId } = await client.send("Browser.getWindowForTarget");
    await client.send("Browser.setWindowBounds", {
      windowId,
      bounds: { windowState: "maximized" },
    });
    return true;
  } finally {
    await client.detach?.().catch(() => {});
  }
}

/**
 * Connects the browser that fills forms and returns a page with `goto`,
 * `evaluate`, `close`, and, for a launched profile, `clearCookies(domains)`.
 */
export async function connectAutomation(
  {
    browser,
    profile,
    verbose = false,
    domains = [],
    headless = false,
    passive = false,
    existingOnly = false,
  },
  dependencies = {},
) {
  if (browser.keepOpen) {
    if (
      browser.attach ||
      findBrowserSource(browser.channel)?.controlProtocol !== "cdp"
    ) {
      throw new Error("--keep-browser-open needs a dedicated Chromium profile");
    }
    headless = false;
  }
  if (
    existingOnly &&
    (browser.attach ||
      findBrowserSource(browser.channel)?.controlProtocol !== "cdp")
  ) {
    return;
  }
  if (browser.attach?.mode === "extension") {
    return connectExtension();
  }
  const source = findBrowserSource(browser.channel);
  if (source?.family === "safari") {
    if (
      browser.attach ||
      browser.import ||
      browser.restrictions.length ||
      Object.keys(browser.preferences).length
    ) {
      throw new Error("Safari requires an isolated automation session");
    }
    const connection = await (dependencies.launchWebDriver ?? launchWebDriver)({
      browser: source.id,
      driverPath: browser.executable ?? undefined,
      headless: false,
      bidi: false,
      verbose,
    });
    return {
      headless: false,
      async goto(url) {
        if (/^about:blank/i.test(url)) {
          throw new Error("A real destination is required");
        }
        await connection.page.goto(url);
      },
      evaluate: (script) => connection.page.evaluate(script),
      click: (selector) => connection.page.click(selector),
      close: () => connection.close(),
    };
  }
  if (source?.controlProtocol === "bidi") {
    return connectWebDriverAutomation(
      { browser, profile, verbose, domains, headless },
      dependencies,
    );
  }
  const options = launchOptions(browser, profile, verbose, domains, headless);
  const startDomain = ["npmjs.com", "nuget.org"].includes(domains[0])
    ? `www.${domains[0]}`
    : domains[0];
  options.args = [
    !headless && domains.length
      ? startDomain === "www.nuget.org"
        ? "https://www.nuget.org/account/TrustedPublishing"
        : `https://${startDomain}/`
      : "chrome://version/",
  ];
  let endpoint;
  if (!browser.attach) {
    assertDedicatedProfile(profile);
    await ensureProfileIgnored(profile, { verbose });
    options.remoteDebuggingPort = configuredCdpPort();
    endpoint = await (dependencies.runningEndpoint ?? runningEndpoint)(
      profile,
      options.remoteDebuggingPort,
    );
  }
  if (existingOnly && !endpoint) {
    return undefined;
  }
  const connection = endpoint
    ? await (dependencies.connectBrowser ?? connectBrowser)({
        engine: "playwright",
        wsEndpoint: endpoint,
        timeout: 10_000,
        verbose,
      })
    : await launchWindow(options, passive, dependencies);
  let page = connection.page;
  const context = page.context();
  async function selectRealPage() {
    if (page.url?.() === "about:blank") {
      const existing = context
        .pages()
        .find((tab) => tab.url() !== "about:blank");
      page = existing ?? page;
      if (!existing) {
        await page.goto(options.args[0]);
      }
    }
  }
  let closing;
  const close = () =>
    (closing ??= (async () => {
      for (const [tab, { forget }] of owned) {
        if (!tab.isClosed?.()) {
          await tab.close().catch(() => {});
        }
        if (tab.isClosed?.()) {
          await forget();
        }
      }
      if (endpoint || browser.keepOpen) {
        if (!passive && page && !page.isClosed?.()) {
          await closeExtraPages(page);
        }
        return connection.detach({ page: page ?? undefined });
      }
      await connection.close();
      if (!browser.attach) {
        await forgetEndpoint(profile, connection.remoteDebuggingPort);
      }
    })());
  const owned = new Map();
  let selected;
  async function selectOrigin(url) {
    const origin = new URL(url).origin;
    if (selected === origin && page && !page.isClosed?.()) {
      return;
    }
    const existing =
      Array.from(owned).find(
        ([tab, entry]) => entry.origin === origin && !tab.isClosed?.(),
      )?.[0] ??
      context
        .pages()
        .find(
          (tab) => !tab.isClosed?.() && tab.url()?.startsWith(`${origin}/`),
        );
    if (existing) {
      page = existing;
    } else if (passive && endpoint) {
      page = null;
    }
    selected = origin;
  }
  try {
    if (endpoint && !browser.attach) {
      await reapTargets(context, profile);
    }
    if (passive) {
      if (domains.length) {
        await selectOrigin(`https://${startDomain}/`);
      }
    } else {
      await selectRealPage();
    }
    if (endpoint) {
      if (!passive) {
        page = await reuseNpmPage(page);
        // A dedicated profile may keep tabs from an interrupted run; leave one.
        await closeExtraPages(page);
      }
    } else {
      if (!browser.attach) {
        await rememberEndpoint(profile, connection.remoteDebuggingPort).catch(
          (error) => {
            if (verbose) {
              console.error(
                `Could not record browser endpoint: ${error.message}`,
              );
            }
          },
        );
      }
      if (!passive) {
        await closeExtraPages(page);
      }
    }
  } catch (error) {
    if (!passive) {
      await closeExtraPages(page).catch(() => {});
    }
    await close();
    throw error;
  }
  if (!passive && !headless) {
    await maximizeWindow(page).catch(() => {});
  }
  return {
    headless: headless && !endpoint,
    selectOrigin,
    async focus() {
      await page.bringToFront?.();
    },
    reused: Boolean(endpoint),
    async goto(url, { refresh = false } = {}) {
      if (/^about:blank/i.test(url)) {
        throw new Error("A real target URL is required");
      }
      const origin = new URL(url).origin;
      if (passive && selected !== origin) {
        await selectOrigin(url);
      }
      if (!page || page.isClosed?.()) {
        const created = await registryTarget(
          context,
          url,
          browser.attach ? undefined : profile,
        );
        page = created.page;
        owned.set(page, { origin, forget: created.forget });
        selected = origin;
        return;
      }
      if (!refresh && passive && page.url() === url) {
        return;
      }
      if (
        selected === origin &&
        (owned.has(page) || !endpoint) &&
        origin === "https://www.nuget.org" &&
        /^https:\/\/(?:login\.live\.com|login\.microsoftonline\.com|github\.com)\//.test(
          page.url(),
        )
      ) {
        return;
      }
      try {
        return await page.goto(url);
      } catch (error) {
        if (owned.has(page)) {
          await page.close().catch(() => {});
        }
        throw error;
      }
    },
    click: (selector, options) => page.click(selector, options),
    pid: () => connection.pid?.(),
    evaluate: (script) => page.evaluate(script),
    url: () => page?.url() ?? "",
    pages: () => context.pages(),
    closed: () =>
      context.browser?.()?.isConnected?.() === false ||
      Boolean(page?.isClosed?.()),
    // A text-only Links Notation snapshot, for diagnosing a page that will not
    // progress without a screenshot.
    snapshot: (options = {}) => {
      const cacheFile = profile
        ? path.join(profile, "prm-page-cache.json")
        : undefined;
      const key = [
        page.url?.() ?? "",
        options.reason ?? "page",
        options.directory ?? "",
      ].join("|");
      return cachedPageResult(
        { file: cacheFile, key, ttlMs: options.ttlMs },
        () => capturePageLinks(page, options),
      );
    },
    async closePage() {
      const previous = page;
      if (!previous) {
        return;
      }
      if (passive) {
        if (owned.has(previous)) {
          await previous.close();
        }
        page = null;
        return;
      }
      // Keep the dedicated slot alive until goto has a fresh target.
      await closeExtraPages(page);
    },
    close,
    async addCookies(cookies) {
      if (cookies.length === 0) {
        return;
      }
      await context.addCookies(cookies);
    },
    async clearCookies(names) {
      for (const name of names) {
        const escaped = name.replaceAll(".", "\\.");
        await context.clearCookies({
          domain: new RegExp(`(?:^|\\.)${escaped}$`),
        });
      }
    },
  };
}

async function connectExtension() {
  const directory = relayExtensionDirectory();
  await cp(EXTENSION_DIRECTORY, directory, { recursive: true });
  const relay = await attachViaExtension({
    timeoutMs: EXTENSION_TIMEOUT_MS,
    onListening: () => console.error(extensionInstructions(directory)),
  });
  let session = null;
  let currentUrl = "";
  const api = {
    async goto(url) {
      if (/^about:blank/i.test(url)) {
        throw new Error("A real destination is required");
      }
      currentUrl = url;
      if (session) {
        await session.send("Page.navigate", { url });
      } else {
        const { tabId } = await relay.newTab(url);
        session = await relay.session(tabId);
      }
    },
    url: () => currentUrl,
    pages: () => [api],
    async click(selector) {
      const position = await api.evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element || element.matches(':disabled')) throw new Error('element unavailable');
        element.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = element.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        if (!element.contains(document.elementFromPoint(x, y))) throw new Error('element is obscured');
        return { x, y };
      })()`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await session.send("Input.dispatchMouseEvent", {
          ...position,
          type,
          button: "left",
          clickCount: 1,
        });
      }
    },
    async evaluate(expression) {
      const { result, exceptionDetails } = await session.send(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
      );
      if (exceptionDetails) {
        throw new Error(
          `the page script failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`,
        );
      }
      return result.value;
    },
    /** Closes only the working tab, keeping the relay for a fresh attempt. */
    async closePage() {
      const tab = session;
      session = null;
      currentUrl = "";
      await tab?.send("Page.close").catch(() => {});
      await tab?.detach().catch(() => {});
    },
    async close() {
      await api.closePage();
      await relay.close();
    },
  };
  return api;
}

// LaunchServices -g keeps a fresh Chrome behind the user's application.
// A private symlink keeps paths out of the script and preserves browser argv.
async function launchWindow(options, passive, dependencies) {
  const launch = dependencies.launchRealBrowser ?? launchRealBrowser;
  if (passive && options.restrictions) {
    options.restrictions = options.restrictions.filter(
      (flag) => flag !== "start-maximized",
    );
  }
  if (
    !passive ||
    options.headless ||
    process.platform !== "darwin" ||
    dependencies.launchRealBrowser
  ) {
    return launch(options);
  }
  const executable = await resolveLaunchExecutable(options);
  const bundle = executable.match(/^(.+\.app)\/Contents\/MacOS\//)?.[1];
  if (!bundle) {
    return launch(options);
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), "prm-launch-"));
  try {
    await symlink(bundle, path.join(directory, "browser.app"));
    const executablePath = path.join(directory, "launch");
    await writeFile(
      executablePath,
      '#!/bin/sh\nexec /usr/bin/open -g -n -W -a "${0%/*}/browser.app" --args "$@"\n',
      { mode: 0o700 },
    );
    return await launch({ ...options, executablePath });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
