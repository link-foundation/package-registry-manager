import { auditRepository } from "./repository-audit.mjs";
import { publisherSession } from "./publisher-session.mjs";
import { probeDocker } from "./container-publish.mjs";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import { launchChannels } from "./browser-catalogue.mjs";
import { parseBrowserOptions } from "./browser-options.mjs";
import { inspectReference } from "./bootstrap-reference.mjs";
import { inspectRepository } from "./discovery.mjs";
import { parseRegistry } from "./model.mjs";
import { buildPlans } from "./plan.mjs";
import { probeEnvironment, renderPrerequisites } from "./prerequisites.mjs";
import { probeRegistryState } from "./registry-state.mjs";
import {
  BROWSER_MODES,
  defaultBrowserProfile,
  executePlans,
} from "./setup.mjs";
import { importSources, preloadCredentialDatabase } from "./sign-in-import.mjs";
import { accountCommand } from "./organization-setup.mjs";
import { defaultScope } from "./default-scope.mjs";
import { renderStatusText } from "./status.mjs";
import { workflowReport } from "./status-workflows.mjs";
import { selectedInspection } from "./readiness.mjs";
const HELP = `Usage: package-registry-manager-js [global options] <command>

Commands:
  inspect                         Discover supported package manifests
  plan [--registry <registry>]    Print ordered setup plans
  setup --registry <registry>     Bootstrap or attach trusted publishing
  setup --all                     Set up every publishable package in one session
  status                          Show live release jobs and registry versions

Global options:
  -h, --help                      Print this help
  -V, --version                   Print the version
  --repository <path>             Inspect a checkout, repeat for setup --all
  --verify-publishers             Verify npm, crates.io, PyPI and NuGet settings using the browser
  --keep-browser-open             Leave dedicated Chromium running for reuse
  --org <org> | --user <login>      Scan repositories through gh-manager
  --scan-checkpoint <directory>     Persist and resume completed account inspections
  --secret-name <template>         Secret name; supports {REGISTRY}, {REPO}, {ORG}
  --rotate-token <secret>          Explicitly replace a legacy crates.io token
  --migrate                       Convert jobs to OIDC with token fallback, then verify releases
  --delete-token-secrets          Opt in to verified unused token and expiry cleanup
  --token-expiry-days <N>          Read browser token inventory in account scans
  --format <text|json>            Output format (default: text)
  --offline                       Use local evidence only for status
  --verbose                       Print command details and output, and
                                  list the manifests inspection skipped

Plan and setup options:
  --publisher-only                Reconcile only the selected NuGet policy and NUGET_USER
  --recover-release <version>     Reconcile setup and verify a new release from the current head
  --allow-release-push <sha>      Authorize one empty commit on that exact default-branch head
  --verify-release                Also watch the release workflow and confirm
                                  that the next version has provenance
  --workflow <file>               Trusted-publisher workflow file in
                                  .github/workflows, when detection finds
                                  several or the wrong one
  --add-publish-job                Propose missing publishing jobs in a draft PR;
                                  --workflow chooses its target file
  --environment <name>            GitHub environment of the trusted publisher
  --ref <branch|pr>               Bootstrap a pushed branch or PR head before merge
  --package <name>                Plan only this package, or select it for
                                  setup when a registry has several

Status options:
  --run <id>                      Read this release run instead of the newest
  --wait                          Poll until the release run finishes
  --interval-ms <N>               Poll interval for --wait (default: 5000)
  --timeout-ms <N>                Wait limit for --wait (default: 1800000)
  --require-ready                 Exit nonzero unless publishers are verified
  --require-published             Exit nonzero unless every version is on its
                                  registry
  --no-release                    Skip GitHub release-run lookups

Setup options:
  --dry-run                       Print the flow without running it (default)
  --execute                       Run the flow and open a visible browser
  --yes                           Confirm publishing, secret changes, and
                                  form submission in advance; Docker Hub
                                  tokens are generated and old managed tokens
                                  revoked automatically
  --no-browser                    Print the setup URL instead
  --open-with <app>               Open sign-in and approval pages in this
                                  application instead of the default browser,
                                  such as "Google Chrome" (macOS) or firefox
  --container-path auto|local|web|oidc  Container publishing route (default: auto)
  --container-tag TAG              Image tag (default: manifest version or latest)
  --container-context DIR          Build context relative to repository (default: .)
  --container-latest               Also push :latest (explicit opt-in)
  --manual                        Keep legacy registry setup; crates.io: create, use, and revoke the
                                  first-publish token by hand instead of
                                  through the crates.io API
  --sign-out                      Sign out at the end of setup: npm logout
                                  for the npm session this run signed in, and
                                  removal of the crates.io sign-in it brought
                                  into the automated profile. Without it the
                                  next run reuses both sessions; npm ends its
                                  session token after two hours
  --browser <default|automated>   Open sign-in and approval pages in your
                                  default browser, or in the automated profile;
                                  npm reuses the automated profile
  --browser-channel <channel>     Installed browser channel (default: chrome):
                                  ${launchChannels().join(", ")}
  --browser-executable <path>     Installed browser executable to launch
                                  instead of the channel's
  --browser-profile <path>        Dedicated automation profile, used to fill
                                  forms (default: per-user state directory)
  --browser-import <browser>[:<profile>]|default|auto
                                  Copy data from your installed browser profile:
                                  ${importSources().join(", ")}
                                  into the automated profile; default takes the
                                  system default browser, auto discovers
                                  registry cookies and pauses for ambiguity
  --browser-import-scope <full|domains>
                                  Import the whole profile, or only the
                                  registry's sign-in cookies (default: full
                                  for a named browser, domains otherwise)
  --browser-attach <mode>         Fill forms in your own browser instead:
                                  snapshot[:<profile>] launches a temporary
                                  copy of your profile, extension drives your
                                  running browser through the Browser
                                  Commander extension
  --browser-pref <key=value>      Browser preference for the automated
                                  profile, such as intl.accept_languages=en;
                                  may be repeated
  --browser-restriction <name>    Launch restriction or preset, such as
                                  no-extensions; may be repeated
`;

export async function main(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      ref: { type: "string" },
      repository: { type: "string", multiple: true },
      org: { type: "string" },
      user: { type: "string" },
      "secret-name": { type: "string" },
      "rotate-token": { type: "string" },
      migrate: { type: "boolean", default: false },
      "delete-token-secrets": { type: "boolean", default: false },
      "token-expiry-days": { type: "string" },
      format: { type: "string", default: "text" },
      verbose: { type: "boolean", default: false },
      "scan-checkpoint": { type: "string" },
      offline: { type: "boolean", default: false },
      "publisher-only": { type: "boolean" },
      "recover-release": { type: "string" },
      "allow-release-push": { type: "string" },
      "verify-release": { type: "boolean", default: false },
      workflow: { type: "string" },
      "add-publish-job": { type: "boolean", default: false },
      run: { type: "string" },
      wait: { type: "boolean", default: false },
      "interval-ms": { type: "string" },
      "timeout-ms": { type: "string" },
      "require-ready": { type: "boolean", default: false },
      "require-published": { type: "boolean", default: false },
      "no-release": { type: "boolean", default: false },
      environment: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      registry: { type: "string", multiple: true },
      package: { type: "string" },
      execute: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      "no-browser": { type: "boolean", default: false },
      "open-with": { type: "string" },
      "sign-out": { type: "boolean", default: false },
      "keep-session": { type: "boolean", default: false },
      "container-path": { type: "string", default: "auto" },
      "container-tag": { type: "string" },
      "container-context": { type: "string", default: "." },
      "container-latest": { type: "boolean", default: false },
      manual: { type: "boolean", default: false },
      browser: { type: "string", default: "default" },
      "browser-channel": { type: "string", default: "chrome" },
      "keep-browser-open": { type: "boolean" },
      "verify-publishers": { type: "boolean" },
      "browser-profile": { type: "string" },
      "browser-executable": { type: "string" },
      "browser-import": { type: "string" },
      "browser-import-scope": { type: "string" },
      "browser-attach": { type: "string" },
      "browser-pref": { type: "string", multiple: true },
      "browser-restriction": { type: "string", multiple: true },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "V", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (values.version) {
    process.stdout.write(`package-registry-manager ${packageVersion()}\n`);
    return;
  }
  if (positionals.length !== 1) {
    throw new Error(
      "expected exactly one command: inspect, plan, setup, or status",
    );
  }
  if (
    values["publisher-only"] &&
    (positionals[0] !== "setup" ||
      values.registry?.join(",") !== "nuget" ||
      values.all ||
      values.org ||
      values.user ||
      values.migrate ||
      values["recover-release"] ||
      values["verify-release"] ||
      values["rotate-token"] ||
      values["delete-token-secrets"])
  ) {
    throw new Error(
      "--publisher-only requires setup --registry nuget for a single package without release or token changes",
    );
  }
  if (!["text", "json"].includes(values.format)) {
    throw new Error("--format must be 'text' or 'json'");
  }
  if (!BROWSER_MODES.includes(values.browser)) {
    throw new Error("--browser must be 'default' or 'automated'");
  }
  const browserOptions = parseBrowserOptions({
    channel: values["browser-channel"],
    executable: values["browser-executable"],
    importFrom: values["browser-import"],
    importScope: values["browser-import-scope"],
    attach: values["browser-attach"],
    preferences: values["browser-pref"],
    restrictions: values["browser-restriction"],
    profileGiven: values["browser-profile"] !== undefined,
  });

  browserOptions.keepOpen = values["keep-browser-open"];
  if (values["verify-publishers"] && (values.offline || values["no-browser"])) {
    throw new Error("--verify-publishers requires online browser access");
  }
  if (!values.verbose && (values.execute || values["verify-publishers"])) {
    preloadCredentialDatabase();
  }
  if (
    values["recover-release"] !== undefined ||
    values["allow-release-push"] !== undefined
  ) {
    if (
      positionals[0] !== "setup" ||
      !values.execute ||
      values.all ||
      values.org ||
      values.user ||
      values.offline ||
      values.migrate ||
      values["verify-release"] ||
      !/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,127}$/.test(
        values["recover-release"] ?? "",
      )
    ) {
      throw new Error(
        "--recover-release VERSION requires online setup --execute for a single package without --verify-release or --migrate",
      );
    }
    if (
      values["allow-release-push"] !== undefined &&
      !/^[a-f0-9]{40}$/.test(values["allow-release-push"])
    ) {
      throw new Error(
        "--allow-release-push requires the full reviewed commit SHA",
      );
    }
    if (!values["no-browser"]) {
      values["verify-publishers"] = true;
    }
  }
  const session = publisherSession(values, browserOptions);
  try {
    return await runCommand(
      values,
      positionals[0],
      browserOptions,
      session.options,
    );
  } finally {
    await session.close();
  }
}

async function runCommand(values, command, browserOptions, probeOptions) {
  if (
    command === "status" &&
    values.offline &&
    (values.org || values.user || values.wait || values.run || values.ref)
  ) {
    throw new Error(
      "offline status requires a local checkout without --wait or --run",
    );
  }
  if (command === "status") {
    probeOptions.statusOnly = true;
    probeOptions.containerTag = nonEmpty(
      values["container-tag"],
      "--container-tag",
    );
  }
  if (!values.org && !values.user) {
    Object.assign(values, await defaultScope(values));
  }
  const roots = [
    ...new Set((values.repository ?? ["."]).map((root) => path.resolve(root))),
  ];
  const [repository] = roots;
  if (roots.length > 1 && (command !== "setup" || !values.all || values.ref)) {
    throw new Error("Repeat --repository with setup --all and no --ref");
  }
  const registries = (values.registry ?? []).map(parseRegistry);
  const rotateToken = values["rotate-token"];
  if (
    values.migrate &&
    (command !== "setup" ||
      rotateToken !== undefined ||
      !values.registry?.length ||
      registries.some(
        (registry) => !["crates-io", "npm", "pypi"].includes(registry),
      ))
  ) {
    throw new Error(
      "--migrate requires setup with crates-io, npm or pypi and cannot use --rotate-token",
    );
  }
  if (
    rotateToken !== undefined &&
    (command !== "setup" ||
      registries.join() !== "crates-io" ||
      !/^[A-Z_][A-Z0-9_]{0,244}$/.test(rotateToken) ||
      rotateToken.startsWith("GITHUB_"))
  ) {
    throw new Error(
      "--rotate-token requires setup --registry crates-io and a valid secret name",
    );
  }
  const runId = parseRunId(values.run);
  const intervalMs = parseMilliseconds(
    values["interval-ms"],
    "--interval-ms",
    5_000,
  );
  const timeoutMs = parseMilliseconds(
    values["timeout-ms"],
    "--timeout-ms",
    30 * 60_000,
  );
  if (command !== "status") {
    for (const option of [
      "run",
      "wait",
      "interval-ms",
      "timeout-ms",
      "require-published",
      "require-ready",
      "no-release",
    ]) {
      if (values[option] !== undefined && values[option] !== false) {
        throw new Error(`--${option} requires the status command`);
      }
    }
  }
  if (values.wait && values["no-release"]) {
    throw new Error("--wait and --no-release are mutually exclusive");
  }
  if (values.run !== undefined && values["no-release"]) {
    throw new Error("--run and --no-release are mutually exclusive");
  }
  const tokenExpiryDays =
    values["token-expiry-days"] === undefined
      ? undefined
      : Number(values["token-expiry-days"]);
  if (
    tokenExpiryDays !== undefined &&
    (!/^\d+$/.test(values["token-expiry-days"]) ||
      !Number.isInteger(tokenExpiryDays) ||
      tokenExpiryDays < 0 ||
      tokenExpiryDays > 365 ||
      !(values.org || values.user))
  ) {
    throw new Error(
      "--token-expiry-days requires an account scan and an integer between 0 and 365",
    );
  }
  const checkpoint = nonEmpty(values["scan-checkpoint"], "--scan-checkpoint");
  if (checkpoint && (command !== "inspect" || !(values.org || values.user))) {
    throw new Error("--scan-checkpoint requires inspect with --org or --user");
  }
  if (values.org || values.user) {
    if (values.org && values.user) {
      throw new Error("--org and --user are mutually exclusive");
    }
    if (command === "status" && (runId !== undefined || values.wait)) {
      throw new Error("account status does not support --run or --wait");
    }
    if (values.repository !== undefined || values.ref) {
      throw new Error("account scans cannot use --repository or --ref");
    }
    if (!["inspect", "plan", "setup", "status"].includes(command)) {
      throw new Error(`unknown command '${command}'`);
    }
    if (
      command === "setup" &&
      ((!values.all && !rotateToken && !values.migrate) || values.package)
    ) {
      throw new Error("account setup requires --all without --package");
    }
    if (values["dry-run"] && values.execute) {
      throw new Error("--dry-run and --execute are mutually exclusive");
    }
    if (values.yes && !values.execute) {
      throw new Error("--yes requires --execute");
    }
    if (values["no-browser"] && !values.execute) {
      throw new Error("--no-browser requires --execute");
    }
    if (values["open-with"] !== undefined && values["no-browser"]) {
      throw new Error("--open-with and --no-browser are mutually exclusive");
    }
    if (values["sign-out"] && values["keep-session"]) {
      throw new Error("--sign-out and --keep-session are mutually exclusive");
    }
    return accountCommand(
      command,
      {
        ...probeOptions,
        workflow: values.workflow,
        noRelease: values["no-release"],
        requireReady: values["require-ready"],
        requirePublished: values["require-published"],
        org: values.org,
        user: values.user,
        format: values.format,
        offline: values.offline,
        checkpoint,
        verbose: values.verbose,
        registries,
        execute: values.execute,
        yes: values.yes,
        noBrowser: values["no-browser"],
        secretName: values["secret-name"],
        rotateToken,
        migrate: values.migrate,
        deleteTokenSecrets: values["delete-token-secrets"],
        tokenExpiryDays,
        package: values.package,
        browser: values.browser,
        browserOptions,
        browserProfile: path.resolve(
          values["browser-profile"] ??
            defaultBrowserProfile({ channel: browserOptions.channel }),
        ),
        openWith: nonEmpty(values["open-with"], "--open-with"),
        keepSession: !values["sign-out"],
        planOptions: {
          container: await containerOptions(values),
          workflow: values.workflow,
          publisherEnvironment: values.environment,
          addPublishJob: values["add-publish-job"],
          migrate: values.migrate,
          deleteTokenSecrets: values["delete-token-secrets"],
          manual: values.manual,
          verifyRelease: values["verify-release"],
        },
      },
      outputPlans,
    );
  }
  const discovered = values.ref
    ? await inspectReference(repository, values.ref, {
        includeSkipped: values.verbose,
      })
    : await inspectRepository(repository, { includeSkipped: values.verbose });
  const probeSelection =
    command === "status"
      ? selectedInspection(discovered, { registries, package: values.package })
      : discovered;
  if (
    command === "status" &&
    values.package &&
    !probeSelection.packages.length
  ) {
    throw new Error(`package '${values.package}' was not found`);
  }
  const inspection =
    values.offline || !probeSelection.packages.length
      ? probeSelection
      : await probeRegistryState(probeSelection, probeOptions);
  if (command === "inspect") {
    if (!values.offline) {
      inspection.branch_protection = await auditRepository(inspection);
    }
    outputInspection(inspection, values.format);
    return;
  }

  if (command === "status") {
    const report = await workflowReport(inspection, {
      ...probeOptions,
      workflow: await workflowOverride(repository, values.workflow),
      runId,
      wait: values.wait,
      noRelease: values["no-release"],
      offline: values.offline,
      intervalMs,
      timeoutMs,
      onPoll: values.verbose
        ? (s) =>
            console.error(`status: run ${s.run?.id ?? "pending"} ${s.state}`)
        : undefined,
    });
    if (values["require-ready"] && !report.readiness.ok) {
      process.exitCode = 1;
    }
    if (values.format === "json") {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        renderStatusText(report, { verbose: values.verbose }),
      );
    }
    if (
      runId !== undefined &&
      (!report.releases?.length ||
        report.releases.some((r) => r.state === "unavailable" || !r.run))
    ) {
      throw new Error("Requested release evidence is unavailable");
    }
    if (values["require-published"] && !report.summary.ok) {
      process.exitCode = 1;
    }
    if (
      values.wait &&
      (!report.releases.length ||
        report.releases.some((r) => r.state !== "succeeded" || r.wait_timeout))
    ) {
      process.exitCode = 1;
    }
    return;
  }
  if (!["plan", "setup"].includes(command)) {
    throw new Error(`unknown command '${command}'`);
  }
  const packages = selectedPackages(inspection, registries, values.package);
  const needsTool = (registry) =>
    packages.some((item) => item.registry === registry && item.publishable);
  const environment = await probeEnvironment({
    offline: values.offline,
    verbose: values.verbose,
    python: needsTool("pypi"),
    npm: needsTool("npm"),
  });
  const planOptions = {
    container: await containerOptions(values, needsTool("docker-hub")),
    rotateToken,
    migrate: values.migrate,
    deleteTokenSecrets: values["delete-token-secrets"],
    ref: values.ref,
    verifyRelease: values["verify-release"],
    recoverRelease: values["recover-release"],
    manual: values.manual,
    workflow: await workflowOverride(
      repository,
      values.workflow,
      values["add-publish-job"],
    ),
    addPublishJob: values["add-publish-job"],
    publisherEnvironment: nonEmpty(values.environment, "--environment"),
    environment,
    browser: browserSummary(command, values, browserOptions),
  };
  if (command === "plan") {
    const plans = filterPlans(
      buildPlans(inspection, registries, planOptions),
      values.package,
    );
    outputPlans(plans, values.format);
    return;
  }
  if (values.all && values.package) {
    throw new Error("--all and --package are mutually exclusive");
  }
  if (!values.all && registries.length !== 1) {
    throw new Error("setup requires exactly one --registry <registry>");
  }
  if (values["dry-run"] && values.execute) {
    throw new Error("--dry-run and --execute are mutually exclusive");
  }
  if (values.yes && !values.execute) {
    throw new Error("--yes requires --execute");
  }
  if (values["no-browser"] && !values.execute) {
    throw new Error("--no-browser requires --execute");
  }
  if (values["open-with"] !== undefined && values["no-browser"]) {
    throw new Error("--open-with and --no-browser are mutually exclusive");
  }
  if (values["sign-out"] && values["keep-session"]) {
    throw new Error("--sign-out and --keep-session are mutually exclusive");
  }

  const plans = buildPlans(inspection, registries, planOptions);
  for (const root of roots.slice(1)) {
    const local = await inspectRepository(root, {
      includeSkipped: values.verbose,
    });
    const checked = values.offline
      ? local
      : await probeRegistryState(local, probeOptions);
    plans.push(
      ...buildPlans(checked, registries, {
        ...planOptions,
        workflow: await workflowOverride(
          root,
          values.workflow,
          values["add-publish-job"],
        ),
      }),
    );
  }
  const selected =
    values.all || (values.migrate && !values.package)
      ? plans.filter((plan) => plan.package.publishable)
      : [selectPlan(plans, values.package)];
  if (values["recover-release"]) {
    const { planRecovery } = await import("./release-recovery.mjs");
    planRecovery(
      selected[0],
      values["recover-release"],
      values["allow-release-push"],
    );
  }
  if (values["publisher-only"]) {
    const plan = selected[0];
    plan.steps = plan.steps.filter(
      (step) => step.id === "configure-nuget-policy",
    );
    if (plan.steps.length !== 1) {
      throw new Error("No NuGet publisher configuration step for this package");
    }
  }
  outputPlans(selected, values.format);
  await executePlans(
    selected,
    {
      inspection,
      releaseGateway: async () =>
        (await import("./github.mjs")).githubServices().rest,
      npmAuth: probeOptions.npmAuth,
      automation: probeOptions.approvalPage?.(),
      accountScan: roots.length > 1,
      format: values.format,
      workflow: planOptions.workflow,
      publisherEnvironment: planOptions.publisherEnvironment,
      repository,
      execute: values.execute,
      yes: values.yes,
      noBrowser: values["no-browser"],
      openWith: nonEmpty(values["open-with"], "--open-with"),
      keepSession: !values["sign-out"],
      secretName: values["secret-name"],
      rotateToken,
      migrate: values.migrate,
      deleteTokenSecrets: values["delete-token-secrets"],
      quietBrowser: selected.some((plan) =>
        plan.steps.some((step) =>
          ["manage-registry-token", "rotate-crates-token"].includes(step.id),
        ),
      ),
      browser: values.browser,
      browserOptions,
      browserProfile: path.resolve(
        values["browser-profile"] ??
          defaultBrowserProfile({ channel: browserOptions.channel }),
      ),
      verbose: values.verbose,
      verifyRelease: values["verify-release"],
    },
    values.all || values.migrate,
  );
}

function parseRunId(value) {
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(value) || Number(value) <= 0) {
    throw new Error("--run must be a positive run id");
  }
  return Number(value);
}

function parseMilliseconds(value, option, fallback) {
  if (value === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(value) || Number(value) <= 0) {
    throw new Error(`${option} must be a positive integer`);
  }
  return Number(value);
}

async function workflowOverride(repository, workflow, adding = false) {
  if (workflow === undefined) {
    return undefined;
  }
  if (!/^[\w.-]+\.ya?ml$/.test(workflow)) {
    throw new Error(
      "--workflow must be a workflow file name in .github/workflows, such as release.yml",
    );
  }
  const file = path.join(repository, ".github/workflows", workflow);
  const found = await stat(file).then(
    (metadata) => metadata.isFile(),
    () => false,
  );
  if (!found && !adding) {
    throw new Error(`--workflow: .github/workflows/${workflow} does not exist`);
  }
  return workflow;
}

function nonEmpty(value, option) {
  if (value !== undefined && !value.trim()) {
    throw new Error(`${option} must not be empty`);
  }
  return value?.trim();
}

function browserSummary(command, values, browserOptions) {
  if (command === "setup" && values["no-browser"]) {
    return { mode: "none" };
  }
  if (command !== "setup") {
    return { mode: "default", channel: values["browser-channel"] };
  }
  return {
    mode: values.browser,
    channel: browserOptions.channel,
    profile:
      values.browser === "automated" && !browserOptions.attach
        ? path.resolve(
            values["browser-profile"] ??
              defaultBrowserProfile({ channel: browserOptions.channel }),
          )
        : undefined,
    import: browserOptions.import ?? undefined,
    attach: browserOptions.attach ?? undefined,
  };
}

/** Keeps the plans of `packageName`, or every plan without one. */
function filterPlans(plans, packageName) {
  if (plans.length === 0) {
    throw new Error("no matching package manifests were found");
  }
  if (!packageName) {
    return plans;
  }
  const named = plans.filter((plan) => plan.package.name === packageName);
  if (named.length === 0) {
    throw new Error(`package '${packageName}' was not found`);
  }
  return named;
}

function selectPlan(plans, packageName) {
  if (packageName) {
    const plan = plans.find(
      (candidate) => candidate.package.name === packageName,
    );
    if (!plan) {
      throw new Error(
        `package '${packageName}' was not found for this registry`,
      );
    }
    return plan;
  }
  if (plans.length === 0) {
    throw new Error("no matching package manifests were found");
  }
  const publishable = plans.filter((plan) => plan.package.publishable);
  const candidates = publishable.length > 0 ? publishable : plans;
  if (candidates.length > 1) {
    throw new Error(
      "multiple packages use this registry; select one with --package <name>",
    );
  }
  return candidates[0];
}

function outputInspection(inspection, format) {
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Repository: ${inspection.repository.root}\n`);
  if (inspection.branch_protection) {
    process.stdout.write(`${inspection.branch_protection.summary}\n`);
  }
  if (inspection.packages.length === 0) {
    process.stdout.write("No supported package manifests found.\n");
  }
  for (const packageInfo of inspection.packages) {
    const details = [
      packageInfo.manifest,
      packageInfo.publishable ? "publishable" : "not publishable",
    ];
    if (packageInfo.exists_on_registry !== undefined) {
      details.push(
        packageInfo.exists_on_registry ? "published" : "not published yet",
      );
    }
    if (packageInfo.registry_http_status) {
      details.push(
        `registry state unknown (HTTP ${packageInfo.registry_http_status})`,
      );
    }
    if (packageInfo.publishing_policy === "oidc-with-token-fallback") {
      details.push("trusted publishing + token fallback");
    } else if (packageInfo.trusted_publishing) {
      details.push("trusted publishing");
    }
    process.stdout.write(
      `- ${packageInfo.registry}: ${packageInfo.name} (${details.join(", ")})\n`,
    );
    if (packageInfo.workflow && packageInfo.publishable) {
      process.stdout.write(`  workflow: ${publisherSummary(packageInfo)}\n`);
    }
    for (const warning of packageInfo.warnings ?? []) {
      process.stdout.write(`  warning: ${warning}\n`);
    }
  }
  for (const item of inspection.skipped ?? []) {
    process.stdout.write(`skipped ${item.manifest}: ${item.reason}\n`);
  }
}

function publisherSummary({ workflow, workflow_jobs, environment }) {
  const details = [];
  if (workflow_jobs?.length) {
    details.push(
      `${workflow_jobs.length > 1 ? "jobs" : "job"} ${workflow_jobs.join(", ")}`,
    );
  }
  if (environment) {
    details.push(`environment ${environment}`);
  }
  return details.length > 0 ? `${workflow} (${details.join("; ")})` : workflow;
}

function selectedPackages(inspection, registries, packageName) {
  return inspection.packages.filter(
    (packageInfo) =>
      (!registries.length || registries.includes(packageInfo.registry)) &&
      (!packageName || packageInfo.name === packageName),
  );
}

async function containerOptions(values, needed = true) {
  return {
    path: values["container-path"],
    tag: values["container-tag"],
    context: values["container-context"],
    latest: values["container-latest"],
    dockerAvailable:
      needed && values["container-path"] === "auto"
        ? await probeDocker({ verbose: values.verbose })
        : false,
  };
}

function outputPlans(plans, format) {
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(plans, null, 2)}\n`);
    return;
  }
  for (const plan of plans) {
    const mode = plan.mode ? ` (${plan.mode})` : "";
    process.stdout.write(`${plan.registry}: ${plan.package.name}${mode}\n`);
    process.stdout.write(
      `  credentials: ${plan.credential_policy.description}\n`,
    );
    if (plan.mode === "complete") {
      process.stdout.write("  trusted publishing is configured\n");
    }
    if (plan.skipped_reason) {
      process.stdout.write(`  skipped: ${plan.skipped_reason}\n`);
    }
    if (plan.trusted_publisher) {
      process.stdout.write(
        `  trusted publisher: ${publisherSummary({
          ...plan.package,
          workflow: plan.trusted_publisher.workflow,
          environment: plan.trusted_publisher.environment,
          workflow_jobs:
            plan.trusted_publisher.workflow === plan.package.workflow
              ? plan.package.workflow_jobs
              : undefined,
        })}\n`,
      );
    }
    for (const warning of plan.package.warnings ?? []) {
      process.stdout.write(`  warning: ${warning}\n`);
    }
    for (const line of renderPrerequisites(plan.prerequisites ?? [])) {
      process.stdout.write(`${line}\n`);
    }
    plan.steps.forEach((step, index) => {
      const when = step.when ? ` [when ${step.when}]` : "";
      process.stdout.write(`  ${index + 1}. ${step.title}${when}\n`);
      if (step.id === "publish-container") {
        process.stdout.write(`     ${step.description}\n`);
      }
      if (step.command) {
        const cwd = step.cwd && step.cwd !== "." ? `(in ${step.cwd}) ` : "";
        process.stdout.write(
          `     $ ${cwd}${step.command.program} ${step.command.args.join(" ")}\n`,
        );
      }
      if (step.url) {
        process.stdout.write(`     ${step.url}\n`);
      }
    });
  }
}

function packageVersion() {
  const manifest = new URL("../package.json", import.meta.url);
  return JSON.parse(readFileSync(manifest, "utf8")).version;
}
