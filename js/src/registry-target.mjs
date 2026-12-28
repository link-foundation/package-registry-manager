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

// Journal only opaque target IDs inside PRM's dedicated profile. Never infer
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
    if ((await readFile(record, "utf8").catch(() => "")) !== match[2]) {
      continue;
    }
    for (const tab of context.pages()) {
      if (
        (await target(context, tab).catch(() => null))?.targetId === match[2]
      ) {
        await tab.close();
      }
    }
    await unlink(record).catch(() => {});
  }
}

export async function registryTarget(context, url, profile) {
  const source = context.pages().find((tab) => !tab.isClosed?.());
  if (!source || !context.newCDPSession) {
    throw new Error("Background browser targets are unavailable");
  }
  const client = await context.newCDPSession(source);
  let targetId, record;
  const forget = async () => {
    if (record) {
      await unlink(record).catch(() => {});
    }
  };
  try {
    const { targetInfo } = await client.send("Target.getTargetInfo");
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
      await writeFile(record, targetId, { mode: 0o600, flag: "wx" });
    }
    const matches = async (tab) =>
      tab !== source &&
      (await target(context, tab).catch(() => null))?.targetId === targetId;
    // Subscribe before scanning so a concurrently delivered target isn't lost.
    const pending = context.waitForEvent?.("page", {
      predicate: matches,
      timeout: 10000,
    });
    pending?.catch(() => {});
    let page;
    for (const tab of context.pages()) {
      if (await matches(tab)) {
        page = tab;
        break;
      }
    }
    page ??= await pending;
    if (!page) {
      throw new Error("Browser target was not attached");
    }
    await page.waitForLoadState?.("domcontentloaded", { timeout: 10000 });
    if (page.url().startsWith("chrome-error:")) {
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
