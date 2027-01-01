import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
export async function nativePrompt(signal) {
  if (process.platform !== "darwin") {
    return;
  }
  const result = await run(
    "/usr/bin/osascript",
    [
      "-l",
      "JavaScript",
      fileURLToPath(new URL("./npm-prompt.js", import.meta.url)),
    ],
    { signal, timeout: 2000 },
  ).catch(() => undefined);
  return result?.stdout.trim();
}

// Only a new failure indication can release a pending security-key request.
// Driver errors can also mean that the click already navigated the page.
export class KeyRequest {
  constructor(log = () => {}, onStatus = () => {}) {
    this.report = (state, message) => {
      if (this.status !== state) {
        this.status = state;
        onStatus(state);
        log(`  Security key ${message}`);
      }
    };
  }
  requested() {
    this.pending = true;
    this.started = Date.now();
    this.report("attempted", "click attempted. Waiting for request evidence.");
  }
  expired() {
    this.report("timed-out", "approval expired. Resume with a fresh npm link.");
  }
  pending = false;
  retried = false;
  seen = false;
  async observe(state, signal, prompt = nativePrompt) {
    if (state?.webauthn === "active") {
      if (!this.pending || !this.active) {
        this.report("active", "WebAuthn request active.");
      }
      this.active = true;
      this.pending = true;
    }
    const rejected =
      state?.webauthn === "rejected" &&
      (this.active || state.serial !== this.serial);
    if (this.active && ["idle", "completed"].includes(state?.webauthn)) {
      this.active = false;
      this.started = Date.now();
      this.seen = false;
    }
    if (state?.serial !== undefined) {
      this.serial = state.serial;
    }
    if (
      this.pending &&
      (rejected ||
        (state?.dismissed && !this.previous && state.webauthn !== "active"))
    ) {
      this.report("rejected", "request rejected.");
      this.active = false;
      if (this.retried) {
        this.stop = true;
        return;
      }
      this.pending = false;
      this.retried = true;
      this.seen = false;
    }
    if (
      this.pending &&
      state?.key &&
      !this.active &&
      !this.seen &&
      Date.now() - this.started >= 30000
    ) {
      this.expired();
      this.stop = true;
      return;
    }
    if (this.pending && !this.seen) {
      const result = await Promise.resolve()
        .then(() => prompt(signal))
        .catch(() => undefined);
      if (signal?.aborted) {
        return;
      }
      this.seen = ["visible", "raised"].includes(result);
      if (this.seen) {
        this.report("visible", "prompt visible.");
        this.report("pending", "user approval pending.");
      } else if (result === "absent") {
        this.report("absent", "native prompt absent at last check.");
      } else {
        this.report("unavailable", "prompt visibility unavailable.");
      }
    }
    if (state) {
      this.previous = Boolean(state.dismissed);
    }
  }
}

// Record only promise lifecycle. Never retain request options, responses or errors.
export const lifecycle = `
  const credentials = globalThis.navigator?.credentials;
  if (credentials && !globalThis.__prmKey && location.hostname === 'www.npmjs.com') {
    const tracker = { state: 'idle', serial: 0 };
    const get = credentials.get;
    try {
      credentials.get = function (...args) {
        if (!args[0]?.publicKey) return get.apply(this,args);
        const serial = ++tracker.serial;
        tracker.state = 'active';
        const finish = state => { if (tracker.serial === serial) tracker.state = state; };
        try {
          const result = get.apply(this,args);
          result.then(() => finish('completed'), () => finish('rejected'));
          return result;
        } catch (error) { finish('rejected'); throw error; }
      };
      globalThis.__prmKey = tracker;
    } catch { /* Observation is optional on locked-down browsers. */ }
  }
`;
