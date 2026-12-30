import {
  registryLocation,
  attachRegistryBrowser,
  registryTarget,
  reapTargets,
} from "./registry-target.mjs";
import os from "node:os";
import {
  readFile,
  cp,
  mkdtemp,
  symlink,
  writeFile,
  rm,
} from "node:fs/promises";
import path from "node:path";

import {
  attachViaExtension,
  EXTENSION_DIRECTORY,
  launchRealBrowser,
  resolveLaunchExecutable,
  findBrowserSource,
} from "browser-commander";

import { connectWebDriverAutomation } from "./webdriver-automation.mjs";
import {
  configuredCdpPort,
  forgetEndpoint,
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
    startUrl,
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
    return connectExtension(dependencies);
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
    const connection = await (dependencies.launchWebDriver ?? launchSafari)({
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
    startUrl ??
      (domains.length
        ? startDomain === "www.nuget.org"
          ? "https://www.nuget.org/account/TrustedPublishing"
          : `https://${startDomain}/`
        : "chrome://version/"),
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
    ? await (dependencies.connectBrowser ?? attachRegistryBrowser)({
        engine: "playwright",
        wsEndpoint: endpoint,
        destination: options.args[0],
        timeout: 10_000,
        verbose,
      })
    : await launchWindow(options, dependencies);
  let page = connection.page;
  const context = page.context();
  const placeholder = (tab) => !tab.url?.() || /^about:blank/i.test(tab.url());
  const approval = (url) =>
    /^https:\/\/(?:www\.)?npmjs\.com\/(?:auth\/|login(?:[/?]|$)|settings\/)/.test(
      url,
    );
  let closing;
  const close = () =>
    (closing ??= (async () => {
      for (const [tab, { forget, origin }] of owned) {
        if (!registryLocation(tab.url(), origin)) {
          await forget();
          continue;
        }
        if (!tab.isClosed?.()) {
          await tab.close().catch(() => {});
        }
        if (tab.isClosed?.()) {
          await forget();
        }
      }
      if (endpoint || browser.keepOpen) {
        return connection.detach({ page: page ?? undefined });
      }
      await connection.close();
      if (!browser.attach) {
        await forgetEndpoint(profile, connection.remoteDebuggingPort);
      }
    })());
  const owned = new Map();
  if (!endpoint && startUrl && approval(startUrl)) {
    owned.set(page, {
      origin: new URL(startUrl).origin,
      forget: async () => {},
    });
  }
  let selected;
  if (connection.created) {
    selected = new URL(options.args[0]).origin;
    owned.set(page, { origin: selected, forget: connection.forget });
  }
  async function selectOrigin(url) {
    const origin = new URL(url).origin;
    if (
      selected === origin &&
      page &&
      !page.isClosed?.() &&
      registryLocation(page.url(), origin)
    ) {
      return;
    }
    const existing =
      Array.from(owned).find(
        ([tab, entry]) =>
          entry.origin === origin &&
          !tab.isClosed?.() &&
          registryLocation(tab.url(), origin),
      )?.[0] ??
      context
        .pages()
        .find(
          (tab) =>
            !tab.isClosed?.() &&
            !approval(tab.url()) &&
            tab.url()?.startsWith(`${origin}/`),
        );
    if (existing) {
      page = existing;
    } else if (endpoint) {
      page = null;
    }
    selected = origin;
  }
  try {
    if (endpoint && !browser.attach) {
      await reapTargets(context, profile);
    }
    if (domains.length || startUrl) {
      const initial = page;
      await selectOrigin(options.args[0]);
      if (!page && placeholder(initial)) {
        page = initial;
      }
      if (page && placeholder(page)) {
        await page.goto(options.args[0]);
      }
    }
    if (!endpoint && !browser.attach) {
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
  } catch (error) {
    await close();
    throw error;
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
      if (
        (endpoint || passive) &&
        (selected !== origin || !registryLocation(page?.url(), origin))
      ) {
        await selectOrigin(url);
      }
      if (endpoint && approval(url) && page && !owned.has(page)) {
        page = null;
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
      if (!refresh && page.url() === url) {
        return;
      }
      if (
        !refresh &&
        selected === origin &&
        (owned.has(page) || !endpoint) &&
        ((origin === "https://central.sonatype.com" &&
          /^(?:chrome-error:|https:\/\/(?:identity\.sonatype\.com|github\.com)\/)/.test(
            page.url(),
          )) ||
          (origin === "https://www.nuget.org" &&
            /^https:\/\/(?:login\.live\.com|login\.microsoft\.com|login\.microsoftonline\.com|github\.com)\//.test(
              page.url(),
            )))
      ) {
        return;
      }
      try {
        const result = await page.goto(url);
        if (approval(url) && !endpoint && !owned.has(page)) {
          owned.set(page, { origin, forget: async () => {} });
        }
        return result;
      } catch {
        if (
          owned.has(page) &&
          origin === "https://central.sonatype.com" &&
          page.url()?.startsWith("chrome-error:")
        ) {
          return;
        }
        if (owned.has(page)) {
          await page.close().catch(() => {});
        }
        throw new Error("Registry navigation failed");
      }
    },
    click: (selector, options) => page.click(selector, options),
    async prepareApprovalClick(selector) {
      const tab = page;
      const position = await tab.evaluate(clickPosition(selector)).catch(() => {
        if (verbose) {
          console.error("Waiting for an unobscured npm approval control.");
        }
      });
      if (position) {
        return () => tab.mouse.click(position.x, position.y);
      }
    },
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
    async closeApproval() {
      if (
        page &&
        owned.has(page) &&
        ["https://www.npmjs.com", "https://npmjs.com"].includes(
          owned.get(page).origin,
        ) &&
        (endpoint || context.pages().length > 1)
      ) {
        await this.closePage();
      }
    },
    async closePage() {
      const previous = page;
      if (!previous) {
        return;
      }
      if (owned.has(previous)) {
        if (registryLocation(previous.url(), owned.get(previous).origin)) {
          await previous.close();
        }
        await owned.get(previous).forget();
        owned.delete(previous);
      }
      page = null;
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

// Background tabs can suspend the animation frames Playwright uses to
// check stability. Hit-test the target before sending trusted mouse input.
function clickPosition(selector) {
  return `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element || element.matches(':disabled') || element.closest('[aria-disabled="true"]')) throw new Error('element unavailable');
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    if (!rect.width || !rect.height || !element.contains(document.elementFromPoint(x, y))) throw new Error('element is obscured');
    return { x, y };
  })()`;
}

async function connectExtension(dependencies) {
  const directory =
    dependencies.extensionDirectory ?? relayExtensionDirectory();
  await cp(EXTENSION_DIRECTORY, directory, { recursive: true });
  const handler = path.join(directory, "relay-handler.js");
  const source = await readFile(handler, "utf8");
  const background = source.replace(
    "{ url: params.url }",
    "{ url: params.url, active: false }",
  );
  if (background === source) {
    throw new Error("Background extension tabs unsupported");
  }
  await writeFile(
    handler,
    `const prmCreated=new Set();\n${background.replace("return { tabId: tab.id };", "prmCreated.add(tab.id); return { tabId: tab.id };").replace("await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);", "try {await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);} catch {if(prmCreated.delete(tabId)) await chrome.tabs.remove(tabId); throw new Error('Cannot attach to registry tab');} prmCreated.delete(tabId);")}`,
  );
  const relay = await (dependencies.attachViaExtension ?? attachViaExtension)({
    timeoutMs: EXTENSION_TIMEOUT_MS,
    onListening: () => console.error(extensionInstructions(directory)),
  });
  let session = null;
  let currentUrl = "",
    ownedId,
    origin,
    borrowed = false;
  const api = {
    async goto(url, { refresh = false } = {}) {
      if (/^about:blank/i.test(url)) {
        throw new Error("A real destination is required");
      }
      const tabs = await relay.tabs();
      const current = tabs.find((t) => t.tabId === ownedId);
      currentUrl = current?.url ?? "";
      if (!refresh && currentUrl === url && session) {
        return;
      }
      if (
        (borrowed && currentUrl !== url) ||
        (current && !registryLocation(currentUrl, origin))
      ) {
        await api.closePage();
      }
      if (!current) {
        session = null;
        ownedId = undefined;
      }
      try {
        if (session) {
          const result = await session.send("Page.navigate", { url });
          if (result?.errorText) {
            throw new Error();
          }
        } else {
          const existing =
            !refresh &&
            !url.includes("?") &&
            !url.includes("#") &&
            !["npmjs.com", "www.npmjs.com"].includes(new URL(url).hostname) &&
            tabs.find((t) => t.url === url);
          borrowed = Boolean(existing);
          ownedId = existing ? existing.tabId : (await relay.newTab(url)).tabId;
          session = await relay.session(ownedId);
        }
        origin = new URL(url).origin;
        currentUrl =
          (await relay.tabs()).find((t) => t.tabId === ownedId)?.url ?? "";
      } catch {
        await api.closePage();
        throw new Error("Extension navigation failed");
      }
    },
    async focus() {
      await session?.send("Page.bringToFront");
    },
    url: () => currentUrl,
    pages: () => [api],
    async click(selector) {
      const position = await api.evaluate(clickPosition(selector));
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
      currentUrl =
        (await relay.tabs()).find((t) => t.tabId === ownedId)?.url ?? "";
      return result.value;
    },
    async closeApproval() {
      if (["https://www.npmjs.com", "https://npmjs.com"].includes(origin)) {
        await api.closePage();
      }
    },
    /** Closes only the working tab, keeping the relay for a fresh attempt. */
    async closePage() {
      const tab =
        session ??
        (ownedId === undefined
          ? null
          : await relay.session(ownedId).catch(() => null));
      if (tab && !borrowed && origin) {
        const active = await relay.tabs().catch(() => []);
        const target = active.find((t) => t.tabId === ownedId);
        borrowed = !target || !registryLocation(target.url, origin);
      }
      ownedId = undefined;
      origin = undefined;
      session = null;
      currentUrl = "";
      if (!borrowed) {
        await tab?.send("Page.close").catch(() => {});
      }
      borrowed = false;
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
async function launchWindow(options, dependencies) {
  const launch = dependencies.launchRealBrowser ?? launchRealBrowser;
  if (options.restrictions) {
    options.restrictions = options.restrictions.filter(
      (flag) => flag !== "start-maximized",
    );
  }
  if (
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

// SafariDriver accepts a real first navigation. Avoid the generic adapter's
// unconditional driver.get("about:blank") before handing the session back.
async function launchSafari({ browser, driverPath }) {
  const { default: safari } = await import("selenium-webdriver/safari.js");
  const { By, Builder } = await import("selenium-webdriver");
  const preview =
    browser === "safari-tp" || browser === "safari-technology-preview";
  const builder = new Builder()
    .forBrowser("safari")
    .setSafariOptions(new safari.Options().setTechnologyPreview(preview));
  const service = driverPath
    ? new safari.ServiceBuilder(driverPath).build()
    : null;
  let driver;
  try {
    if (service) {
      builder.usingServer(await service.start());
    }
    driver = await builder.build();
  } catch (error) {
    await service?.kill();
    throw error;
  }
  return {
    page: {
      goto: (url) => driver.get(url),
      evaluate: (script) =>
        driver.executeScript("return (0,eval)(arguments[0])", script),
      click: async (selector) =>
        (await driver.findElement(By.css(selector))).click(),
    },
    close: async () => {
      try {
        await driver.quit();
      } finally {
        await service?.kill();
      }
    },
  };
}
