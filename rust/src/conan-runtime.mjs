import { setTimeout as pause } from "node:timers/promises";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { checkpoint, digest, identityFor } from "./provider-accounts.mjs";
import { auditRegistration } from "./provider-browser.mjs";
import {
  auditRun,
  effectiveSecret,
  retryAudit,
  setupAudit,
} from "./conan-integrations.mjs";
import { auditVerdict } from "./branch-health.mjs";

// Use an allowlist, including for creation and test_package. Do not give recipe
// subprocesses either class of credential or the caller's GitHub token.
export const baseEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|HOME|USERPROFILE|SYSTEMROOT|TMP|TMPDIR|TEMP|LANG|LOCALAPPDATA|APPDATA|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|DISPLAY)$/i.test(
        key,
      ),
    ),
  );
export async function isolated(action) {
  const directory = await mkdtemp(path.join(tmpdir(), "prm-conan-"));
  try {
    return await action(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
export function invoke(
  file,
  args,
  { cwd = homedir(), env = {}, input = "", timeout = 60000 } = {},
) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        env: { ...baseEnvironment(), ...env },
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const status = auditVerdict({ name: "provider" }, stderr);
          reject(new Error(status));
        } else {
          resolve(stdout);
        }
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// Reject fallback backends (including file stores). Both directions are private
// pipes. The checkpoint contains only the fact that registration was started.
const script = `
import sys,json,keyring
store=keyring.get_keyring()
if type(store).__module__ not in ('keyring.backends.macOS','keyring.backends.SecretService','keyring.backends.Windows'):
    raise RuntimeError()
op,key,value=json.load(sys.stdin)
service='package-registry-manager/conan-audit'
if op=='read':
    print(json.dumps(store.get_password(service,key)))
elif op=='save':
    store.set_password(service,key,value)
    if store.get_password(service,key)!=value: raise RuntimeError()
elif op=='clear' and store.get_password(service,key):
    store.delete_password(service,key)
`;
async function vault(op, key, value) {
  try {
    const out = await invoke("python3", ["-I", "-c", script], {
      input: JSON.stringify([op, key, value]),
    });
    return op === "read" ? JSON.parse(out) : null;
  } catch {
    throw new Error("secure-storage-required");
  }
}

export function auditResult(doc) {
  if (doc.conan_error || doc.error) {
    return auditVerdict(
      { name: "provider" },
      String(doc.conan_error || doc.error),
    );
  }
  const rows = Object.values(doc.data ?? {});
  if (
    !rows.length ||
    rows.some(
      (r) => r.error || !Number.isSafeInteger(r.vulnerabilities?.totalCount),
    )
  ) {
    return "unavailable";
  }
  return rows.some((r) => r.vulnerabilities.totalCount > 0)
    ? "findings"
    : "clean";
}

async function probe(integration, value) {
  return isolated(async (cwd) => {
    const env = { [integration.secret]: value };
    if (integration.provider === "CONANCENTER") {
      env.CONAN_HOME = cwd;
    }
    try {
      const result = await invoke(
        "conan",
        [
          "audit",
          "list",
          "zlib/1.3.1",
          "-p",
          integration.provider.toLowerCase(),
          "-f",
          "json",
        ],
        { cwd, env },
      );
      const status = auditResult(JSON.parse(result));
      return ["findings", "clean"].includes(status) ? "activated" : status;
    } catch (error) {
      return ["rate-limited", "access-denied", "activation-pending"].includes(
        error.message,
      )
        ? error.message
        : "unavailable";
    }
  });
}

export async function executeAudit(input, integration, github, load) {
  const { slug, environment, register, noBrowser, replace } = input;
  if (!slug) {
    return { ...integration, status: "repository-required" };
  }
  const { secret, provider } = integration;
  const identity = await identityFor("conan-audit");
  const state = await checkpoint([
    input.recover ? "recovery" : "registration",
    provider,
    identity.email?.toLowerCase(),
  ]);
  const key = digest([slug, environment, secret]);
  const pending = await checkpoint(["staging", key]);
  const replacement = process.env[secret];
  const effective = () => effectiveSecret(github, slug, secret, environment);
  const scope = environment ? { repo: slug, environment } : { repo: slug };
  const io = {
    evidence: () => auditRun(github, slug, integration),
    effective,
    pending: state.pending,
    resume: !noBrowser,
    staged: async () => ((await pending.pending()) ? vault("read", key) : null),
    stage: async (value) => {
      // Existing credentials are user-managed and remain available on restart.
      if (value === replacement) {
        return;
      }
      if (!(await pending.pending())) {
        await pending.begin();
      }
      await vault("save", key, value);
    },
    register: async () => {
      if (noBrowser) {
        throw new Error("browser-required");
      }
      if (await vault("read", key)) {
        throw new Error("activation-pending");
      }
      return auditRegistration(
        input,
        await load("browser-commander"),
        state,
        io.stage,
      );
    },
    verify: async (value) => {
      let result = await probe(integration, value);
      if (value !== replacement && (await state.pending())) {
        for (const wait of [2000, 5000, 10000]) {
          if (!["access-denied", "activation-pending"].includes(result)) {
            break;
          }
          await pause(wait);
          result = await probe(integration, value);
        }
      }
      return result === "access-denied" && (await state.pending())
        ? "activation-pending"
        : result;
    },
    delivered: async (value) =>
      (await checkpoint(["delivered", key, digest(value)])).pending(),
    deliver: async (value) => {
      const marker = await checkpoint(["delivered", key, digest(value)]);
      const result = await github.secrets(scope).set(secret, value);
      if (!result.verified) {
        throw new Error("delivery-unverified");
      }
      if (!(await marker.pending())) {
        await marker.begin();
      }
    },
    clear: async () => {
      if (await pending.pending()) {
        await vault("clear", key);
        await pending.finish();
      }
      // Keep registration intent across repositories to avoid duplicate signups.
    },
    retry: async (current) => {
      const marker = await checkpoint([
        "retry",
        slug,
        current.job,
        current.attempt,
      ]);
      if (await marker.pending()) {
        return false;
      }
      return retryAudit(
        github,
        slug,
        integration,
        current,
        (await load("yaml")).parse,
        marker.begin,
      );
    },
  };
  try {
    return await setupAudit(integration, io, {
      execute: true,
      register: register || input.recover,
      recover: input.recover,
      replace,
      replacement,
    });
  } catch (error) {
    return {
      ...integration,
      status: [
        "activation-pending",
        "delivery-unverified",
        "secure-storage-required",
        "browser-required",
        "approved-identity-required",
      ].includes(error.message)
        ? error.message
        : auditVerdict(
            { name: "provider" },
            String(error.status ?? error.message),
          ),
    };
  }
}
