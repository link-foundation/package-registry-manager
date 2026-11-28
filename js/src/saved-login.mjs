// Filling a registry sign-in from the password the maintainer already saved in
// their browser (#26). Chrome's own autofill needs a Touch ID touch per field
// and a click on a popup that belongs to the browser, not the page; reading the
// same saved password from the OS keychain and typing it into the automated
// page removes both steps. Values are used once and never logged.
import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import os from "node:os";
import path from "node:path";

/** The macOS keychain item Chrome encrypts its stored secrets with. */
export const CHROME_SAFE_STORAGE = "Chrome Safe Storage";
/** Chrome's fixed PBKDF2 salt and iteration count for that key. */
const SALT = "saltysalt";
const ITERATIONS = 1003;

/** Chrome's profile directories per platform and browser. */
export function chromeProfileDirectory({
  browser = "chrome",
  profile = "Default",
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  const roots = {
    chrome: {
      darwin: ["Library", "Application Support", "Google", "Chrome"],
      linux: [".config", "google-chrome"],
      win32: ["AppData", "Local", "Google", "Chrome", "User Data"],
    },
    chromium: {
      darwin: ["Library", "Application Support", "Chromium"],
      linux: [".config", "chromium"],
      win32: ["AppData", "Local", "Chromium", "User Data"],
    },
    brave: {
      darwin: [
        "Library",
        "Application Support",
        "BraveSoftware",
        "Brave-Browser",
      ],
      linux: [".config", "BraveSoftware", "Brave-Browser"],
      win32: [
        "AppData",
        "Local",
        "BraveSoftware",
        "Brave-Browser",
        "User Data",
      ],
    },
    edge: {
      darwin: ["Library", "Application Support", "Microsoft Edge"],
      linux: [".config", "microsoft-edge"],
      win32: ["AppData", "Local", "Microsoft", "Edge", "User Data"],
    },
  };
  const parts = roots[browser]?.[platform];
  // Join with the requested platform's separator, not the host's: a macOS
  // profile inspected from Windows still lives under POSIX paths.
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  return parts ? join(home, ...parts, profile) : undefined;
}

/** The URL whose saved password a registry sign-in page asks for. */
export function originMatches(origin, domains) {
  let host;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  return domains.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

/**
 * Decrypts one Chrome secret. `v10`/`v11` are AES-128-CBC and `v20` is
 * AES-256-GCM, both keyed by PBKDF2 of the keychain password.
 */
export function decryptChromePassword(encrypted, password) {
  const buffer = Buffer.from(encrypted ?? []);
  const prefix = buffer.subarray(0, 3).toString("ascii");
  if (prefix === "v10" || prefix === "v11") {
    const key = pbkdf2Sync(password, SALT, ITERATIONS, 16, "sha1");
    const decipher = createDecipheriv(
      "aes-128-cbc",
      key,
      Buffer.alloc(16, 0x20),
    );
    return Buffer.concat([
      decipher.update(buffer.subarray(3)),
      decipher.final(),
    ]).toString("utf8");
  }
  if (prefix === "v20") {
    const key = pbkdf2Sync(password, SALT, ITERATIONS, 32, "sha1");
    const nonce = buffer.subarray(3, 15);
    const tag = buffer.subarray(buffer.length - 16);
    const body = buffer.subarray(15, buffer.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString(
      "utf8",
    );
  }
  return undefined;
}

/** Reads Chrome's encryption password from the macOS keychain. */
export function readKeychainPassword({
  service = CHROME_SAFE_STORAGE,
  platform = process.platform,
  run = execFile,
} = {}) {
  if (platform !== "darwin") {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    run(
      "security",
      ["find-generic-password", "-s", service, "-w"],
      { encoding: "utf8" },
      (error, stdout) => resolve(error ? undefined : String(stdout).trim()),
    );
  });
}

/**
 * Copies `Login Data` and its sidecars to a private directory, so a running
 * browser's locks and writes cannot corrupt the read.
 */
export function snapshotLoginData(directory) {
  const source = path.join(directory, "Login Data");
  if (!existsSync(source)) {
    return undefined;
  }
  const target = mkdtempSync(path.join(os.tmpdir(), "prm-logins-"));
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = `${source}${suffix}`;
    if (existsSync(file)) {
      copyFileSync(file, path.join(target, `Login Data${suffix}`));
    }
  }
  return { directory: target, database: path.join(target, "Login Data") };
}

/**
 * The saved logins of `domains` from a Chromium profile, newest first:
 * `{ origin, username, password }`. Empty when nothing matches or the key is
 * unavailable; a value that fails to decrypt is skipped, not thrown.
 */
export async function readSavedLogins({
  domains,
  browser = "chrome",
  profile = "Default",
  platform = process.platform,
  home = os.homedir(),
  openDatabase,
  readPassword = readKeychainPassword,
} = {}) {
  if (!domains?.length) {
    return [];
  }
  const directory = chromeProfileDirectory({
    browser,
    profile,
    platform,
    home,
  });
  const snapshot = directory && snapshotLoginData(directory);
  if (!snapshot) {
    return [];
  }
  let logins = [];
  try {
    const password = await readPassword({ platform });
    if (!password) {
      return [];
    }
    const database = await (openDatabase ?? openLoginDatabase)(
      snapshot.database,
    );
    try {
      const rows = database
        .prepare(
          "SELECT origin_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0",
        )
        .all();
      for (const row of rows) {
        if (!originMatches(row.origin_url, domains)) {
          continue;
        }
        let value;
        try {
          value = decryptChromePassword(row.password_value, password);
        } catch {
          value = undefined;
        }
        if (value) {
          logins.push({
            origin: row.origin_url,
            username: row.username_value,
            password: value,
          });
        }
      }
    } finally {
      database.close?.();
    }
  } catch {
    logins = [];
  } finally {
    rmSync(snapshot.directory, { recursive: true, force: true });
  }
  return logins;
}

async function openLoginDatabase(file) {
  const { default: Database } = await import("better-sqlite3");
  return new Database(file, { readonly: true, fileMustExist: true });
}

/**
 * The saved login to use for a sign-in page: a username and password pair,
 * preferring the registry's own origin over a shared identity provider.
 */
export function bestSavedLogin(logins, domains = []) {
  // The registry's own site comes first in `domains`; a shared identity
  // provider such as github.com only serves as a fallback.
  const own = logins.find((login) =>
    originMatches(login.origin, domains.slice(0, 1)),
  );
  const chosen = own ?? logins[0];
  return chosen?.username && chosen?.password
    ? { username: chosen.username, password: chosen.password }
    : undefined;
}

/**
 * JavaScript that types a saved login into an empty sign-in form the way a
 * person would, so the page's own framework accepts the values.
 */
export function fillSavedLoginScript({ username, password }) {
  return `(() => {
  const user = ${JSON.stringify(String(username))};
  const secret = ${JSON.stringify(String(password))};
  const setValue = (element, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const username = document.querySelector('input[name="username"], input[type="email"], input[autocomplete="username"]');
  const password = document.querySelector('input[type="password"]');
  if (!username || !password || password.value) return 'missing';
  if (!username.value) setValue(username, user);
  setValue(password, secret);
  password.dispatchEvent(new Event('blur', { bubbles: true }));
  return password.value ? 'filled' : 'missing';
})()`;
}

/**
 * Fills `page` from a saved login. Returns whether the password field now holds
 * a value; the value itself is never logged or returned.
 */
export async function fillSavedLogin(
  page,
  savedLogin,
  { log = () => {} } = {},
) {
  if (!savedLogin?.password || typeof page?.evaluate !== "function") {
    return false;
  }
  const result = await page
    .evaluate(fillSavedLoginScript(savedLogin))
    .catch(() => "missing");
  if (result === "filled") {
    log("  Filled the saved sign-in from your browser.");
    return true;
  }
  return false;
}

/** The saved login for `domains`, or undefined when none can be read. */
export async function savedLoginFor(domains, options = {}) {
  return bestSavedLogin(
    await readSavedLogins({ domains, ...options }),
    domains,
  );
}

/** Whether any Chromium profile directory exists for `browser`. */
export function hasChromeProfile({ browser = "chrome", ...options } = {}) {
  const directory = chromeProfileDirectory({ browser, ...options });
  if (!directory) {
    return false;
  }
  try {
    return readdirSync(directory).includes("Login Data");
  } catch {
    return false;
  }
}
