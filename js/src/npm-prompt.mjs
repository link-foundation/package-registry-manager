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
  pending = false;
  retried = false;
  seen = false;
  async observe(state, signal, prompt = nativePrompt) {
    if (this.pending && !this.seen) {
      const result = await prompt(signal);
      this.seen = ["visible", "raised"].includes(result);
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
