import { spawn } from "command-stream";
import { kill } from "command-stream/zx";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ApprovalOpenFailure,
  EXPIRED_APPROVAL,
  TRUST_STORED,
} from "./approvals.mjs";

/**
 * Preloaded into npm so it treats piped stdout as a terminal. npm only offers
 * web authentication (`Authenticate your account at:`) on a TTY; the tool
 * pipes stdout to find those URLs and open them in a browser.
 */
export const TTY_SHIM = `for (const stream of [process.stdin, process.stdout]) {
  if (!stream.isTTY) {
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  }
}
`;

const TRUST_SHIM = `// npm 12 formats away validation fields. Keep only safe scalar evidence
// from the same response, without buffering the interactive approval link.
if (process.argv[2] === "trust" && process.argv[3] === "list") {
  try {
    const path = require("node:path");
    const cli = require("node:fs").realpathSync(process.argv[1]);
    if (path.basename(cli) === "npm-cli.js") {
      const list = require(path.resolve(path.dirname(cli), "../lib/commands/trust/list.js"));
      const format = list.bodyToOptions;
      if (typeof format === "function") {
        list.bodyToOptions = function (body) {
          const values = format.call(this, body);
          for (const key of ["status", "expired", "validated", "validatedAt", "expiresAt"]) {
            const value = body[key] ?? body[key.replace("At", "_at")];
            if (typeof value === "boolean" || (typeof value === "string" && /^[a-zA-Z0-9 .:+_-]{1,64}$/.test(value))) {
              values[key] = String(value);
            }
          }
          return values;
        };
      }
    }
  } catch {
    // Other npm versions may expose only the formatted identity.
  }
}
`;

const PROMPTS = [
  [/^Login at:?$/i, "login"],
  [/^Authenticate your account at:?$/i, "approve"],
];
const INLINE = /(Login at|Authenticate your account at):?\s+(https?:\/\/\S+)/i;
const linkKind = (label) => (/^login/i.test(label) ? "login" : "approve");
// npm falls back to this prompt when a web login is not completed in time.
const LEGACY_LOGIN = /^Username:/i;
/** Terminal color and cursor escape sequences. */
// eslint-disable-next-line no-control-regex
export const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const clean = (raw) => raw.replace(ANSI, "").trim();

/**
 * Returns a line scanner that reports web-authentication URLs printed by npm,
 * with their kind (`login` or `approve`), and, once, npm's legacy `Username:`
 * prompt, which is printed without a trailing newline.
 */
export function authUrlScanner(onUrl, onLegacyLogin) {
  let pending = "";
  let expectUrl = null;
  let legacy = false;
  const seen = new Set();
  const detectLegacy = (line) => {
    if (onLegacyLogin && !legacy && LEGACY_LOGIN.test(line)) {
      legacy = true;
      onLegacyLogin();
    }
  };
  const report = (url, kind) => {
    if (!seen.has(url)) {
      seen.add(url);
      onUrl(url, kind);
    }
  };
  const scanLine = (raw) => {
    const line = clean(raw);
    detectLegacy(line);
    const inline = INLINE.exec(line);
    const prompt = PROMPTS.find(([pattern]) => pattern.test(line));
    if (inline) {
      report(inline[2], linkKind(inline[1]));
      expectUrl = null;
    } else if (prompt) {
      expectUrl = prompt[1];
    } else if (expectUrl && /^https?:\/\/\S+$/.test(line)) {
      report(line, expectUrl);
      expectUrl = null;
    } else if (line) {
      expectUrl = null;
    }
  };
  return (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop();
    lines.forEach(scanLine);
    detectLegacy(clean(pending));
  };
}

/** Appends a `--require` of the TTY shim to existing NODE_OPTIONS. */
export function nodeOptionsWithShim(existing, shimPath) {
  const quoted = shimPath.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return [existing, `--require "${quoted}"`].filter(Boolean).join(" ");
}

/** Writes the TTY shim to a private temporary directory. */
export async function writeTtyShim(interactive = true) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "prm-shim-"));
  const shim = path.join(directory, "tty-shim.cjs");
  await writeFile(shim, (interactive ? TTY_SHIM : "") + TRUST_SHIM, {
    mode: 0o600,
  });
  return { directory, shim };
}

// Keep an unfinished token until the next chunk so a split URL cannot leak.
export function terminalWriter(write, redact) {
  let pending = "";
  return (chunk) => {
    if (!redact) {
      write(chunk);
      return;
    }
    const text = pending + chunk;
    let end = text.length;
    while (chunk && end && !/\s/.test(text[end - 1])) {
      end--;
    }
    pending = text.slice(end);
    write(text.slice(0, end).replace(/https?:\/\/\S+/gi, "[link hidden]"));
  };
}

/**
 * Runs an exact argument vector with the terminal's stdin and stderr, while
 * mirroring and capturing stdout. stdin stays a real terminal so masked
 * prompts (cargo login, gh secret set) keep working. With
 * `options.stopOnLegacyLogin` the command is stopped at npm's legacy
 * `Username:` prompt and the result has `legacyLogin: true`. With
 * `options.watchStderr` stderr is mirrored too, and the result has
 * `approvalExpired: true` once npm reports an expired approval session.
 */
export function runInteractive(command, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command.program, command.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["inherit", "pipe", options.watchStderr ? "pipe" : "inherit"],
      shell: false,
    });
    let legacyLogin = false;
    let exited = false;
    let stopping = false;
    let link;
    let trustStored = false;
    let approvalPageFailure;
    let approvalLink = false;
    const stopChild = async () => {
      if (stopping || exited || !child.pid) {
        return;
      }
      stopping = true;
      await kill(child.pid, "SIGKILL").catch(() => child.kill());
    };
    const cancelLink = () => link?.abort();
    child.on("exit", () => {
      exited = true;
      cancelLink();
    });
    let openings = Promise.resolve();
    const stop = options.stopOnLegacyLogin
      ? () => {
          legacyLogin = true;
          void stopChild();
        }
      : undefined;
    const scan =
      options.onUrl || stop
        ? authUrlScanner((url, kind) => {
            const approval = options.watchApproval;
            if (approval) {
              approvalLink = true;
              cancelLink();
              link = new globalThis.AbortController();
              if (exited || trustStored) {
                link.abort();
              }
            }
            const signal = link?.signal;
            openings = openings.then(async () => {
              let failure;
              try {
                failure = await options.onUrl?.(url, kind, signal);
              } catch (error) {
                if (!approval) {
                  throw error;
                }
                if (signal.aborted) {
                  return;
                }
                failure = new ApprovalOpenFailure(
                  "browser observer unavailable",
                );
              }
              if (
                approval &&
                !signal.aborted &&
                failure instanceof ApprovalOpenFailure
              ) {
                await stopChild();
                throw failure;
              }
              if (approval && !signal.aborted && typeof failure === "string") {
                approvalPageFailure = failure;
                await stopChild();
              }
            });
            // Observe rejection until the command closes and propagates it.
            openings.catch(() => {});
          }, stop)
        : null;
    const output = terminalWriter(
      (text) => process.stdout.write(text),
      options.watchApproval,
    );
    const diagnostic = terminalWriter(
      (text) => process.stderr.write(text),
      options.watchApproval,
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const start = stdout.length > 256 ? stdout.length - 256 : 0;
      stdout += chunk;
      if (options.mirror !== false) {
        output(chunk);
      }
      if (
        options.trustCreate &&
        !trustStored &&
        TRUST_STORED.test(stdout.slice(start).replace(ANSI, ""))
      ) {
        trustStored = true;
        cancelLink();
      }
      scan?.(chunk);
    });
    let approvalExpired = false;
    let errors = "";
    if (options.watchStderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        diagnostic(chunk);
        errors = `${errors}${chunk}`.slice(-4096);
        approvalExpired ||= EXPIRED_APPROVAL.test(errors.replace(ANSI, ""));
      });
    }
    child.on("error", reject);
    child.on("close", async (code) => {
      output("");
      diagnostic("");
      exited = true;
      cancelLink();
      scan?.("\n");
      try {
        await openings;
        resolve({
          code: code ?? 1,
          stdout,
          stderr: errors,
          legacyLogin,
          approvalExpired,
          ...(options.watchApproval && {
            approvalLink,
            approvalPageFailure,
            trustStored,
          }),
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}
