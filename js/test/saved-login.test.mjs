import assert from "node:assert/strict";
import { createCipheriv, pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  bestSavedLogin,
  chromeProfileDirectory,
  decryptChromePassword,
  fillSavedLogin,
  fillSavedLoginScript,
  originMatches,
  readSavedLogins,
  savedLoginFor,
} from "../src/saved-login.mjs";

const encrypt = (plaintext, password, prefix = "v10") => {
  const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([
    Buffer.from(prefix, "ascii"),
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
};

test("chromeProfileDirectory names each browser's profile", () => {
  assert.equal(
    chromeProfileDirectory({
      platform: "darwin",
      home: "/Users/me",
      profile: "Default",
    }),
    "/Users/me/Library/Application Support/Google/Chrome/Default",
  );
  assert.equal(
    chromeProfileDirectory({
      platform: "linux",
      home: "/home/me",
      profile: "Default",
    }),
    "/home/me/.config/google-chrome/Default",
  );
  assert.equal(
    chromeProfileDirectory({
      browser: "edge",
      platform: "win32",
      home: "C:\\Users\\me",
      profile: "Profile 1",
    }),
    path.win32.join(
      "C:\\Users\\me",
      "AppData",
      "Local",
      "Microsoft",
      "Edge",
      "User Data",
      "Profile 1",
    ),
  );
  assert.equal(chromeProfileDirectory({ browser: "safari" }), undefined);
});

test("originMatches compares hosts, not substrings", () => {
  assert.equal(
    originMatches("https://www.npmjs.com/signup", ["npmjs.com"]),
    true,
  );
  assert.equal(originMatches("https://npmjs.com/login", ["npmjs.com"]), true);
  assert.equal(
    originMatches("https://evilnpmjs.com/login", ["npmjs.com"]),
    false,
  );
  assert.equal(originMatches("not a url", ["npmjs.com"]), false);
});

test("decryptChromePassword round-trips a v10 secret and rejects other prefixes", () => {
  const password = "keychain-password";
  const encrypted = encrypt("hunter2hunter2", password);
  assert.equal(decryptChromePassword(encrypted, password), "hunter2hunter2");
  assert.equal(decryptChromePassword(Buffer.from("xx")), undefined);
  assert.throws(() => decryptChromePassword(encrypted, "wrong"));
});

test("bestSavedLogin prefers the registry's own origin over an identity provider", () => {
  const logins = [
    { origin: "https://github.com/login", username: "me", password: "a" },
    { origin: "https://www.npmjs.com/signup", username: "me", password: "b" },
  ];
  assert.deepEqual(bestSavedLogin(logins, ["npmjs.com"]), {
    username: "me",
    password: "b",
  });
  assert.deepEqual(bestSavedLogin(logins, ["npmjs.com", "github.com"]), {
    username: "me",
    password: "b",
  });
  assert.deepEqual(bestSavedLogin(logins.slice(0, 1), ["npmjs.com"]), {
    username: "me",
    password: "a",
  });
  assert.equal(
    bestSavedLogin([{ origin: "https://x", username: "me" }]),
    undefined,
  );
  assert.equal(bestSavedLogin([]), undefined);
});

test("fillSavedLoginScript quotes the credential into the page", () => {
  const script = fillSavedLoginScript({ username: 'me"x', password: "p\\w" });
  assert.match(script, /const user = "me\\"x";/);
  assert.match(script, /const secret = "p\\\\w";/);
  assert.match(script, /HTMLInputElement\.prototype, 'value'/);
});

test("fillSavedLogin reports whether the field was filled, never the value", async () => {
  const messages = [];
  let script = "";
  const page = {
    evaluate: async (source) => {
      script = source;
      return "filled";
    },
  };
  assert.equal(
    await fillSavedLogin(
      page,
      { username: "me", password: "secret" },
      { log: (message) => messages.push(message) },
    ),
    true,
  );
  assert.match(script, /secret/);
  assert.deepEqual(messages, ["  Filled the saved sign-in from your browser."]);
  assert.equal(
    await fillSavedLogin(
      { evaluate: async () => "missing" },
      { username: "me", password: "s" },
    ),
    false,
  );
  assert.equal(
    await fillSavedLogin({}, { username: "me", password: "s" }),
    false,
  );
  assert.equal(
    await fillSavedLogin({ evaluate: async () => "filled" }, {}),
    false,
  );
});

test("readSavedLogins decrypts the rows of the requested domains", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "prm-saved-login-test-"));
  const directory = path.join(
    home,
    "Library",
    "Application Support",
    "Google",
    "Chrome",
    "Default",
  );
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "Login Data"), "");
  const password = "key";
  const rows = [
    {
      origin_url: "https://www.npmjs.com/signup",
      username_value: "konard",
      password_value: encrypt("npm-secret", password),
    },
    {
      origin_url: "https://example.com/login",
      username_value: "other",
      password_value: encrypt("other-secret", password),
    },
  ];
  const opened = [];
  const options = {
    domains: ["npmjs.com"],
    platform: "darwin",
    home,
    readPassword: async () => password,
    openDatabase: async (file) => {
      opened.push(file);
      return {
        prepare: () => ({ all: () => rows }),
        close: () => {},
      };
    },
  };
  try {
    const logins = await readSavedLogins(options);
    assert.deepEqual(logins, [
      {
        origin: "https://www.npmjs.com/signup",
        username: "konard",
        password: "npm-secret",
      },
    ]);
    assert.match(opened[0], /Login Data$/);
    assert.equal(opened[0].startsWith(home), false);
    assert.deepEqual(await savedLoginFor(["npmjs.com"], options), {
      username: "konard",
      password: "npm-secret",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("readSavedLogins returns nothing without a key, a profile, or domains", async () => {
  assert.deepEqual(
    await readSavedLogins({ domains: ["npmjs.com"], home: "/nonexistent" }),
    [],
  );
  assert.deepEqual(await readSavedLogins({ domains: [] }), []);
  const home = mkdtempSync(path.join(os.tmpdir(), "prm-saved-login-empty-"));
  try {
    assert.deepEqual(
      await readSavedLogins({
        domains: ["npmjs.com"],
        platform: "darwin",
        home,
      }),
      [],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
