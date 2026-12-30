import { setTimeout as pause } from "node:timers/promises";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import {
  checkpoint,
  digest,
  identitiesFor,
  chooseAccount,
} from "./provider-accounts.mjs";
import { auditRegistration } from "./provider-browser.mjs";
import {
  auditRun,
  effectiveSecret,
  retryAudit,
  setupAudit,
} from "./conan-integrations.mjs";
import { readPlan } from "./jfrog.mjs";
import { exchange } from "./jfrog-runtime.mjs";
import { references, coverage } from "./conan-coverage.mjs";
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

export function auditResult(doc, expected = []) {
  if (doc.conan_error || doc.error) {
    return auditVerdict(
      { name: "provider" },
      String(doc.conan_error || doc.error),
    );
  }
  const rows = Object.values(doc.data ?? {});
  if (
    !rows.length ||
    expected.some((ref) => !Object.hasOwn(doc.data, ref)) ||
    rows.some(
      (r) =>
        r.error ||
        !Number.isSafeInteger(r.vulnerabilities?.totalCount) ||
        r.vulnerabilities.totalCount < 0,
    )
  ) {
    return "unavailable";
  }
  return rows.some((r) => r.vulnerabilities.totalCount > 0)
    ? "findings"
    : "clean";
}

// Conan's --lockfile reads only requires. Include build and Python requirements
// without evaluating any project code in the credential-bearing process.
export async function lockedReferences(root, locks = []) {
  const { runtime, build, unmapped } = await references(root, locks);
  if (unmapped.length) {
    throw new Error("invalid-lock");
  }
  return [...new Set([...runtime, ...build])].sort();
}

// Conan prompts even with an environment override. A blank response
// registers only the endpoint and never writes the exchanged token.
export async function privateProvider(cwd, name, url) {
  const options = { cwd, env: { CONAN_HOME: cwd } };
  await invoke(
    "conan",
    ["audit", "provider", "add", name, "--type=private", `--url=${url}`],
    { ...options, input: "\n" },
  );
  const rows = JSON.parse(
    await invoke("conan", ["audit", "provider", "list", "-f", "json"], options),
  );
  if (
    !rows.some(
      (row) => row.name === name && row.type === "private" && row.url === url,
    )
  ) {
    throw new Error("private-provider-unavailable");
  }
}

async function probe(integration, value, refs, io) {
  return isolated(async (cwd) => {
    const env = { [integration.secret]: value };
    if (integration.privateURL) {
      env.CONAN_HOME = cwd;
      await privateProvider(cwd, integration.selected, integration.privateURL);
    }
    if (integration.provider === "CONANCENTER") {
      env.CONAN_HOME = cwd;
    }
    try {
      const args = refs.length ? ["--sbom", "locked.json"] : ["zlib/1.3.1"];
      if (refs.length) {
        await writeFile(
          path.join(cwd, "locked.json"),
          JSON.stringify({
            bomFormat: "CycloneDX",
            components: refs.map((ref) => ({
              purl: `pkg:conan/${ref.replace("/", "@")}`,
            })),
          }),
        );
      }
      const result = await invoke(
        "conan",
        [
          "audit",
          "list",
          ...args,
          "-p",
          integration.selected ?? integration.provider.toLowerCase(),
          "-f",
          "json",
        ],
        { cwd, env },
      );
      const doc = JSON.parse(result);
      if (
        integration.privateURL &&
        doc.provider_url !== integration.privateURL
      ) {
        return "provider-mismatch";
      }
      const status = auditResult(doc, refs);
      if (refs.length && ["findings", "clean"].includes(status)) {
        io.scan = {
          status,
          references: refs.length,
          source: "local-lockfiles",
        };
      }
      return ["findings", "clean"].includes(status) ? "activated" : status;
    } catch (error) {
      return [
        "rate-limited",
        "access-denied",
        "activation-pending",
        "curation-unavailable",
      ].includes(error.message)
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
  if (integration.mode !== "token" || process.env.PRM_JFROG_PLAN) {
    return verifyRuntime(input, integration, github, load);
  }
  const { secret, provider } = integration;
  const identities =
    register || input.recover ? await identitiesFor("conan-audit") : [];
  const selected = chooseAccount(
    identities.map((i) => i.email),
    input.choice,
  );
  if (selected.status) {
    return { ...integration, ...selected };
  }
  const identity = identities.find((i) => i.email === selected.account) ?? {};
  const state = await checkpoint([
    input.recover ? "recovery" : "registration",
    provider,
    identity.email?.toLowerCase(),
  ]);
  const key = digest([slug, environment, secret]);
  const pending = await checkpoint(["staging", key]);
  const replacement = process.env[secret];
  if (replacement && process.env.GITHUB_ACTIONS) {
    return { ...integration, status: "runtime-token-persistence-forbidden" };
  }
  if (replacement?.split(".").length === 3) {
    try {
      if (
        JSON.parse(
          Buffer.from(replacement.split(".")[1], "base64url").toString(),
        ).iss === "https://token.actions.githubusercontent.com"
      ) {
        return { ...integration, status: "github-id-token-forbidden" };
      }
    } catch {
      /* Opaque provider credential. */
    }
  }
  let jobEnvironment;
  const effective = async () => {
    const result = await effectiveSecret(github, slug, secret, jobEnvironment);
    if (result.scope === "environment" && !environment && replace) {
      throw new Error("select-job-environment");
    }
    return result;
  };
  const scope = environment ? { repo: slug, environment } : { repo: slug };
  const io = {
    evidence: async () => {
      const evidence = await auditRun(
        github,
        slug,
        integration,
        (await load("yaml")).parse,
      );
      jobEnvironment = evidence.environment;
      if (
        environment &&
        (jobEnvironment !== environment || evidence.sha !== evidence.tip)
      ) {
        return { status: "environment-unverified" };
      }
      return evidence;
    },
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
        identity,
      );
    },
    verify: async (value) => {
      const refs = await lockedReferences(input.root, integration.locks);
      if (integration.coverage?.expected) {
        io.coverage = coverage(integration.coverage.expected, refs);
      }
      let result = await probe(integration, value, refs, io);
      if (value !== replacement && (await state.pending())) {
        for (const wait of [2000, 5000, 10000]) {
          if (!["access-denied", "activation-pending"].includes(result)) {
            break;
          }
          await pause(wait);
          result = await probe(integration, value, refs, io);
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
        "select-job-environment",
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

async function verifyRuntime(input, integration, github, load) {
  const result = (status) => ({ ...integration, status });
  if (
    integration.mode !== "oidc" ||
    integration.provider === "CONANCENTER" ||
    input.register ||
    input.replace ||
    input.recover
  ) {
    return result("unsafe-or-ambiguous-provider");
  }
  const plan = await readPlan(input.root, input.slug);
  const evidence = await auditRun(
    github,
    input.slug,
    integration,
    (await load("yaml")).parse,
  );
  const ex = evidence.invocation?.exchange;
  if (
    !plan ||
    plan.role !== "audit" ||
    plan.registry !== "conan" ||
    plan.auditProvider !== evidence.invocation?.selected ||
    evidence.workflow !== `.github/workflows/${plan.workflow}` ||
    plan.url !== ex?.tenant ||
    plan.provider !== ex.provider ||
    plan.audience !== ex.audience ||
    !ex.permission ||
    evidence.sha !== evidence.tip ||
    process.env.GITHUB_SHA !== evidence.tip ||
    String(evidence.run) !== process.env.GITHUB_RUN_ID ||
    evidence.key !== plan.job
  ) {
    return { ...result("trusted-exchange-required"), evidence };
  }
  if (
    !["exchange-observed", "exchange-in-progress"].includes(evidence.status)
  ) {
    return { ...result(evidence.status), evidence };
  }
  const expected = await references(input.root, integration.locks);
  const refs = await lockedReferences(input.root, integration.locks);
  if (!refs.length || expected.unmapped.length) {
    return result("incomplete-inventory");
  }
  const io = {};
  try {
    const { token } = await exchange(plan);
    const status = await probe(
      {
        ...integration,
        selected: plan.auditProvider,
        secret: `CONAN_AUDIT_PROVIDER_TOKEN_${integration.provider}`,
        privateURL: plan.url,
      },
      token,
      refs,
      io,
    );
    if (!io.scan) {
      return result(
        status === "access-denied" ? "curation-access-denied" : status,
      );
    }
    return {
      ...result(io.scan.status),
      identity: "verified",
      evidence,
      scan: io.scan,
      coverage: coverage(expected, refs),
    };
  } catch {
    return result("exchange-or-private-audit-unavailable");
  }
}
