import { parseRegistry } from "./model.mjs";
import path from "node:path";
import { approveNpmList } from "./npm-settings.mjs";
import { defaultBrowserProfile } from "./profile.mjs";
export function publisherSession(values, browser, connectPage) {
  const options = {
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
    options.readNpmPublishers = (item, repository) =>
      enqueue(async () => {
        if (values.package && item.name !== values.package) {
          return;
        }
        await (await connection)?.close();
        connection = undefined;
        return approveNpmList(item, repository, {
          browserOptions: browser,
          browserProfile: profile,
          verbose: values.verbose,
        });
      });
  }
  async function connect() {
    if (!values["verify-publishers"]) {
      const { runningEndpoint, configuredCdpPort } =
        await import("./browser-cdp.mjs");
      if (
        browser.attach ||
        !(await runningEndpoint(profile, configuredCdpPort()))
      ) {
        return undefined;
      }
    }
    const { connectAutomation } = await import("./automation.mjs");
    const { CRATES_IO_URL } = await import("./crates-api.mjs");
    return (connectPage ?? connectAutomation)({
      domains: ["crates.io"],
      browser,
      profile,
      verbose: values.verbose,
    }).then(async (page) => {
      try {
        await page.goto(CRATES_IO_URL);
        return page;
      } catch (error) {
        await page.close();
        throw error;
      }
    });
  }
  async function read(name) {
    try {
      connection ??= connect().catch((error) => {
        connection = undefined;
        throw error;
      });
      const page = await connection;
      if (page) {
        const { readCratesPublishers } = await import("./crates-api.mjs");
        return await readCratesPublishers(page, name);
      }
    } catch (error) {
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
    async close() {
      await connection?.then(
        (page) => page?.close(),
        () => {},
      );
    },
  };
}
