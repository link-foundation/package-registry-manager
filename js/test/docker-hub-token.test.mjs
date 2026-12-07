import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createDockerHubToken,
  dockerHubExpiry,
  dockerHubTokenListUrl,
  findDockerHubToken,
  revokeDockerHubTokens,
} from "../src/docker-hub-token.mjs";
import { READ_TOKEN } from "../src/credential-browser.mjs";

test("Docker Hub expiry maps to the smallest supported finite option", () => {
  assert.deepEqual(dockerHubExpiry(30), { days: 30, value: "30days" });
  assert.deepEqual(dockerHubExpiry(31), { days: 60, value: "60days" });
  assert.deepEqual(dockerHubExpiry(90), { days: 90, value: "90days" });
  assert.throws(() => dockerHubExpiry(0), /between 1 and 90/);
  assert.throws(() => dockerHubExpiry(91), /between 1 and 90/);
});

test("Docker Hub token list URL comes from the create form URL", () => {
  assert.equal(
    dockerHubTokenListUrl(
      "https://app.docker.com/settings/personal-access-tokens/create",
    ),
    "https://app.docker.com/settings/personal-access-tokens",
  );
});

test("creates a Docker Hub token by driving the MUI form", async () => {
  const clicks = [];
  const page = {
    async evaluate(script) {
      if (script === READ_TOKEN) {
        return {
          id: "token-id",
          value: "dckr_pat_secret",
          expires_at: undefined,
        };
      }
      return true;
    },
    async click(selector) {
      clicks.push(selector);
    },
  };
  const token = await createDockerHubToken(page, {
    name: "prm-tool-DOCKERHUB_TOKEN-new",
    days: 30,
    delay: async () => {},
  });
  assert.deepEqual(clicks, [
    '[data-prm-step="scope-trigger"]',
    '[data-prm-step="scope-option"]',
    '[data-prm-step="expiry-trigger"]',
    '[data-prm-step="expiry-option"]',
    '[data-prm-step="generate"]',
  ]);
  assert.equal(token.id, "token-id");
  assert.equal(token.name, "prm-tool-DOCKERHUB_TOKEN-new");
  assert.equal(token.value, "dckr_pat_secret");
  assert.ok(Date.parse(token.expires_at) > Date.now());
});

test("revokes every old Docker Hub token with the managed prefix", async () => {
  const clicks = [];
  let oldTokens = 2;
  const page = {
    async goto(url) {
      this.urlValue = url;
    },
    async evaluate(script) {
      if (script.includes("pat-menu-button-")) {
        return oldTokens > 0;
      }
      return true;
    },
    async click(selector) {
      clicks.push(selector);
      if (selector === '[data-prm-step="delete-confirm"]') {
        oldTokens -= 1;
      }
    },
  };
  const removed = await revokeDockerHubTokens(page, {
    createUrl: "https://app.docker.com/settings/personal-access-tokens/create",
    prefix: ["prm-tool-DOCKERHUB_TOKEN", "prm-tool-dockerhub"],
    keepName: "prm-tool-DOCKERHUB_TOKEN-new",
    delay: async () => {},
  });
  assert.equal(removed, 2);
  assert.equal(
    page.urlValue,
    "https://app.docker.com/settings/personal-access-tokens",
  );
  assert.equal(
    clicks.filter((selector) => selector === '[data-prm-step="delete-item"]')
      .length,
    2,
  );
  assert.equal(
    await page.evaluate(
      findDockerHubToken(
        ["prm-tool-DOCKERHUB_TOKEN", "prm-tool-dockerhub"],
        "prm-tool-DOCKERHUB_TOKEN-new",
      ),
    ),
    false,
  );
});
