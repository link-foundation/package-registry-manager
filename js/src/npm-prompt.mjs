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
    this.report("requested", "requested. Waiting for a native prompt.");
  }
  expired() {
    this.report("expired", "approval expired. Resume with a fresh npm link.");
  }
  pending = false;
  retried = false;
  seen = false;
  async observe(state, signal, prompt = nativePrompt) {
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
      } else {
        this.report(
          "unavailable",
          "prompt visibility unavailable. Check the existing browser window. Do not click again while pending.",
        );
      }
    }
    if (this.pending && state?.dismissed && !this.previous && !this.retried) {
      this.pending = false;
      this.retried = true;
      this.seen = false;
    }
    if (state) {
      this.previous = Boolean(state.dismissed);
    }
  }
}
