import { rm, rmdir } from "node:fs/promises";
import { parseRegistry } from "./model.mjs";
import path from "node:path";
import { approveNpmList } from "./npm-settings.mjs";
import { defaultBrowserProfile } from "./profile.mjs";
export function publisherSession(values, browser, connectPage) {
  const options = {
    liveSettings: values["verify-publishers"],
    probeReads: new Map(),
    verbose: values.verbose,
    workflow: values.workflow,
    publisherEnvironment: values.environment,
  };
  const profile = path.resolve(
    values["browser-profile"] ??
      defaultBrowserProfile({ channel: browser.channel }),
  );
  const settings = new Map();
  let connection;
  // A single profile cannot navigate npm approvals and crates.io concurrently.
  let pending = Promise.resolve();
  function enqueue(task) {
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
  }
  if (
    !values["no-browser"] &&
    values["verify-publishers"] &&
    (!values.registry?.length ||
      values.registry.map(parseRegistry).includes("npm"))
  ) {
    options.onNpmExpired = () => {
      auth.expired = true;
    };
    options.hasNpmSession = () => auth.attempted;
    options.readNpmPublishers = (item, repository) => {
      if (values.package && values.package !== item.name) {
        return;
      }
      const key = `npm:${item.name}`;
      if (!settings.has(key)) {
        settings.set(
          key,
          enqueue(async () => {
            const { SetupSession } = await import("./setup.mjs");
            npm ??= new SetupSession(
              { package: item, registry: "npm", steps: [] },
              {
                publisherAudit: true,
                browserOptions: browser,
                browserProfile: profile,
                repository: repository.root,
                log: console.error,
                verbose: values.verbose,
                connectAutomation: () => connect("www.npmjs.com", true),
              },
            );
            try {
              return await approveNpmList(item, npm, auth);
            } catch {
              if (values.verbose) {
                console.error("npm publisher settings unavailable");
              }
            }
          }),
        );
      }
      return settings.get(key);
    };
  }
  let npm;
  const auth = {};
  options.npmAuth = auth;
  options.approvalPage = () => npm?.automation;
  async function connect(domain = "crates.io", interactive = false) {
    const previous = await connection;
    if (previous?.closed?.() || (interactive && previous?.headless)) {
      await previous.close().catch(() => {});
      connection = undefined;
    }
    const { connectAutomation } = await import("./automation.mjs");
    connection ??= (connectPage ?? connectAutomation)({
      domains: [domain],
      browser,
      profile,
      verbose: values.verbose,
      passive: true,
      existingOnly: !values["verify-publishers"],
      headless: !interactive && !browser.keepOpen,
    }).catch((error) => {
      connection = undefined;
      throw error;
    });
    return connection;
  }
  if (values["verify-publishers"] && !values["no-browser"]) {
    options.readWebPublishers = (item, repo) =>
      enqueue(async () => {
        const { webSettings } = await import("./web-settings.mjs");
        const url =
          item.registry === "nuget"
            ? "https://www.nuget.org/account/TrustedPublishing"
            : `https://pypi.org/manage/project/${encodeURIComponent(item.name)}/settings/publishing/`;
        const page = await connect(new URL(url).hostname);
        if (page.url?.() !== url) {
          await page.selectOrigin?.(url);
          if (page.url?.() !== url) {
            await page.goto(url);
          }
        }
        return webSettings(page, item, repo, options);
      }).catch(() => ({
        publisher_settings_reason: `sign in to ${item.registry} and check trusted publishing settings`,
      }));
  }
  let reconnects = 0,
    unavailable;
  async function read(name) {
    if (
      unavailable?.reason?.startsWith("not signed in") &&
      (await connection)?.closed?.()
    ) {
      unavailable = undefined;
    }
    if (unavailable) {
      return unavailable;
    }
    try {
      if (browser.attach && !values["verify-publishers"]) {
        return;
      }
      if ((await connection)?.closed?.() && reconnects++ >= 1) {
        return (unavailable = { reason: "crates.io browser tab closed" });
      }
      const page = await connect();
      if (page) {
        const { readCratesPublishers, ensureCratesPage } =
          await import("./crates-api.mjs");
        await ensureCratesPage(page);
        return await readCratesPublishers(page, name);
      }
    } catch (error) {
      if (
        error.name !== "AbortError" &&
        !error.message.startsWith("not signed in") &&
        (await connection)?.closed?.() &&
        reconnects === 0
      ) {
        return read(name);
      }
      if (
        error.message.startsWith("not signed in") ||
        error.message.startsWith("invalid crates.io") ||
        error.name === "AbortError"
      ) {
        const result = { reason: error.message };
        if (!error.message.startsWith("invalid")) {
          unavailable = result;
        }
        return result;
      }
      if (values.verbose) {
        console.error("Publisher settings unavailable:", error.message);
      }
      return {
        reason: error.message.startsWith("not signed in")
          ? error.message
          : "crates.io publisher settings temporarily unavailable; retry shortly",
      };
    }
  }
  if (
    !values["no-browser"] &&
    (!values.registry?.length ||
      values.registry.map(parseRegistry).includes("crates-io"))
  ) {
    options.readCratesPublishers = (name) => {
      if (values.package && name !== values.package) {
        return;
      }
      if (!settings.has(name)) {
        settings.set(
          name,
          enqueue(() => read(name)).then((result) => {
            if (!Array.isArray(result)) {
              settings.delete(name);
            }
            return result;
          }),
        );
      }
      return settings.get(name);
    };
  }
  return {
    options,
    authenticationChanged() {
      unavailable = undefined;
      reconnects = 0;
      options.probeReads.clear();
      settings.clear();
    },
    async close() {
      await pending;
      npm?.unregisterCleanup?.();
      await npm?.cleanup({ closeBrowser: false });
      if (auth.directory && values["sign-out"]) {
        await rm(auth.env.NPM_CONFIG_USERCONFIG, { force: true });
        await rmdir(auth.directory).catch(() => {});
      }
      await connection?.then(
        (page) => page?.close(),
        () => {},
      );
    },
  };
}
