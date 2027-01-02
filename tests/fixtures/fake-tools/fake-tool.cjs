// Stand-in for node, npm, npx, cargo, git, gh, the default-browser openers
// (open, xdg-open), and the default-browser queries (defaults, xdg-settings,
// both answering Firefox) in the end-to-end tests of both implementations.
// It records every argument vector and keeps just enough state (session,
// trusted publisher) for a resumed run to behave like the real tools.
// Scenarios: FAKE_TFA=off (no 2FA), FAKE_PACK_WARNINGS (npm drops the bin
// while packing), FAKE_BIN_FAILS (the installed bin exits 1), FAKE_BIN_SILENT
// (the installed bin exits 0 without output), FAKE_PACK_JSON=object (npm 12's
// `npm pack --json`, an object keyed by package name), and
// FAKE_RELEASE_RUN=failed-publish (the last release failed with E404), and
// FAKE_REPO_TOKEN_NAMES (comma-separated repository secret names; default NPM_TOKEN),
// FAKE_LEGACY_LOGIN=<n> (the first n web logins fall back to Username:), and
// FAKE_EXPIRED_PUBLISH=<n> (the first n publish approvals expire),
// FAKE_DONE_404=<n> (the first n publish completion polls return 404), and
// FAKE_PAGES=missing|legacy|workflow (the GitHub Pages site; default workflow),
// and FAKE_TRUST_GITHUB=fail (npm trust github fails), and
// FAKE_CARGO_PUBLISH=fail (cargo publish fails). cargo records the
// CARGO_REGISTRY_TOKEN of its environment, so a test can check which child
// received the first-publish token. Like npm 11, npm trust
// asks for a 2FA approval, and `npm trust list --json` holds its URL back, so
// the approval expires and npm fails with E404.
const fs = require("node:fs");
const path = require("node:path");
const tool = path.basename(__filename);
const args = process.argv.slice(2);
const state = process.env.FAKE_STATE;
const log = (entry) =>
  fs.appendFileSync(state + "/log.jsonl", JSON.stringify(entry) + "\n");
const flag = (name) => fs.existsSync(state + "/" + name);
// The real command stays alive until the browser acknowledges the link.
function waitForBrowser(marker) {
  if (!process.env.FAKE_WAIT_FOR_BROWSER) return;
  const timer = setInterval(() => {
    if (flag(marker)) {
      clearInterval(timer);
      clearTimeout(deadline);
    }
  }, 50);
  const deadline = setTimeout(() => process.exit(1), 30000);
}
const set = (name, on) =>
  on
    ? fs.writeFileSync(state + "/" + name, "")
    : fs.rmSync(state + "/" + name, { force: true });
log({
  argv: [tool, ...args],
  cwd: process.cwd(),
  shim: String(process.env.NODE_OPTIONS || "").includes("--require"),
  tty: Boolean(process.stdout.isTTY),
  ...(tool === "cargo"
    ? { registryToken: process.env.CARGO_REGISTRY_TOKEN ?? null }
    : {}),
});
const command = args.join(" ");
const sidecar = (tarball) => tarball + ".json";
// Counts the calls of a scenario and reports whether this one still fails.
const failsAgain = (scenario) => {
  const file = state + "/" + scenario + ".count";
  const count = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
  fs.writeFileSync(file, String(count + 1));
  return count < Number(process.env[scenario] || 0);
};
// Repository-transfer fixture: the old trust must survive a failed attach,
// and revocation is refused unless the replacement has first been installed.
if (process.env.FAKE_TRANSFER && ((tool === "npm" && args[0] === "trust") || (tool === "npx" && args.includes("trust")))) {
  if (args.includes("github")) {
    if (process.env.FAKE_TRUST_GITHUB === "fail") process.exit(1);
    set("trusted", true);
    console.log("Trust configuration created successfully");
  }
  if (args.includes("revoke")) {
    if (!flag("trusted")) process.exit(1);
    set("old-revoked", true);
  }
  for (const [id, repository, file] of [
    ...(!flag("old-revoked") ? [["old-id", "old/pipeline-app", "release.yml"]] : []),
    ...(flag("trusted") ? [["new-id", "acme/pipeline-app", "release.yml"], ["other-id", "acme/release-tools", "release.yml"]] : []),
  ]) console.log(`type: github\nid: ${id}\nrepository: ${repository}\nfile: ${file}\npermissions: publish\n`);
  process.exit(0);
}
if (tool === "xdg-settings") console.log("firefox.desktop");
if (tool === "defaults")
  console.log(
    '(\n    {\n    LSHandlerRoleAll = "org.mozilla.firefox";\n    LSHandlerURLScheme = https;\n}\n)',
  );
if (tool === "node" && args[0] === "--version")
  console.log(process.env.FAKE_NODE_VERSION || "v20.19.4");
if (tool === "npm") {
  if (args[0] === "--version") console.log(process.env.FAKE_STAGE ? "12.2.3" : "11.6.2");
  if (process.env.FAKE_STAGE && args[0] === "stage") {
    if (args[1] === "publish") {
      set("staged", true);
      process.exit(1); // Simulate a lost response after npm accepted the upload.
    }
    if (command !== "stage list pipeline-app --json") process.exit(1);
    console.log(JSON.stringify(flag("staged") ? [{
      packageName: "pipeline-app", version: "0.1.0", actor: "maintainer",
      actorType: "user", shasum: "a".repeat(40),
      status: flag("polled") ? "staged" : "validating",
    }] : []));
    if (flag("staged")) set("polled", true);
  }
  if (args[0] === "whoami") {
    if(flag("session")) console.log("maintainer");
    process.exit(flag("session") ? 0 : 1);
  }
  if(args[0]==="access") {console.log('{"maintainer":"read-write"}');process.exit(0);}
  if (command === "profile get --json") {
    if (!flag("session")) process.exit(1);
    console.log(
      JSON.stringify({
        name: "octo",
        tfa:
          process.env.FAKE_TFA === "off"
            ? false
            : { pending: false, mode: "auth-and-writes" },
      }),
    );
  }
  if (args[0] === "login") {
    console.log("Login at:");
    console.log(process.env.FAKE_NPM_LOGIN_URL || "https://www.npmjs.com/login?next=/login/cli/fake");
    if (failsAgain("FAKE_LEGACY_LOGIN")) {
      // npm's fallback when the web login fails: a prompt without a newline.
      process.stdout.write("Username: ");
      setTimeout(() => process.exit(1), 60000);
      return;
    }
    waitForBrowser("browser-login");
    set("session", true);
  }
  if (args[0] === "logout") set("session", false);
  if (args[0] === "pack") {
    const tarball =
      args[args.indexOf("--pack-destination") + 1] + "/pipeline-app-0.1.0.tgz";
    fs.writeFileSync(tarball, "");
    // The packed package/package.json, read back by the fake install.
    const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
    if (process.env.FAKE_PACK_WARNINGS) {
      delete manifest.bin;
      for (const line of [
        'npm warn pack npm auto-corrected some errors in your package.json when publishing.  Please run "npm pkg fix" to address these errors.',
        "npm warn pack errors corrected:",
        'npm warn pack "bin[pipeline-app]" script name bin/cli.js was invalid and removed',
      ])
        console.error(line);
    }
    fs.writeFileSync(sidecar(tarball), JSON.stringify(manifest));
    const packed = {
      name: manifest.name,
      ...(process.env.FAKE_STAGE ? {shasum: "a".repeat(40)} : {}),
      filename: "pipeline-app-0.1.0.tgz",
      version: "0.1.0",
      size: 120,
      unpackedSize: 300,
      entryCount: 1,
      files: [
        { path: "package.json", size: 300 },
        ...(process.env.FAKE_PACK_FILES ?? "")
          .split(",")
          .filter(Boolean)
          .map((file) => ({ path: file, size: 10 })),
      ],
    };
    console.log(
      JSON.stringify(
        process.env.FAKE_PACK_JSON === "object"
          ? { [manifest.name]: packed }
          : [packed],
      ),
    );
  }
  if (args[0] === "publish" && args.includes("--dry-run")) {
    console.log("dry-run validated");
    process.exit(0);
  }
  if (args[0] === "publish") {
    console.log("Authenticate your account at:");
    console.log(process.env.FAKE_NPM_APPROVAL_URL || "https://www.npmjs.com/auth/cli/fake");
    if (process.env.FAKE_NPM_NAMING_REFUSAL) {
      console.error("npm error 403 403 Forbidden - Package name too similar to existing package rc-upload; try renaming your package to '@acme/pipeline-app'");
      process.exit(1);
    }
    if (failsAgain("FAKE_EXPIRED_PUBLISH")) {
      console.error("npm error Invalid response from web login endpoint");
      process.exit(1);
    }
    if (failsAgain("FAKE_DONE_404")) {
      console.error("npm error 404 Not Found - GET https://registry.npmjs.org/-/v1/done?authId=fake");
      process.exit(1);
    }
    set("published", true);
  }
  if (args[0] === "pkg") console.log("{}");
  if (args[0] === "install") {
    const prefix = args[args.indexOf("--prefix") + 1];
    const manifest = JSON.parse(fs.readFileSync(sidecar(args.at(-1)), "utf8"));
    const root = path.join(prefix, "node_modules", manifest.name);
    const bin = path.join(prefix, "node_modules", ".bin");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
    for (const name of Object.keys(manifest.bin || {})) {
      const body = process.env.FAKE_BIN_FAILS
        ? "process.exit(1);"
        : process.env.FAKE_BIN_SILENT
          ? ""
          : `console.log(${JSON.stringify(manifest.version)});`;
      const target = path.join(root, manifest.bin[name]);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (process.platform === "win32")
        fs.writeFileSync(path.join(bin, name + ".cmd"), "../" + manifest.name + "/" + manifest.bin[name]);
      else fs.symlinkSync(target, path.join(bin, name));
      fs.writeFileSync(
        target,
        `#!${process.execPath}\n${body}\n`,
        { mode: 0o755 },
      );
    }
  }
}
if (tool === "cargo") {
  if (args[0] === "locate-project") console.log(path.resolve("Cargo.toml"));
  if (args.includes("--dry-run") && fs.existsSync("Cargo.lock")) {
    const lock = fs.readFileSync("Cargo.lock", "utf8");
    const manifest = fs.readFileSync("Cargo.toml", "utf8");
    if (lock.includes('version = "0.0.1"') && manifest.includes('version = "0.1.0"')) {
      fs.writeFileSync("Cargo.lock", lock.replace("0.0.1", "0.1.0"));
      if (!args.includes("--allow-dirty")) process.exit(101);
    }
  }
  // cargo login stores the token it reads from the terminal in CARGO_HOME.
  const credentials = path.join(process.env.CARGO_HOME, "credentials.toml");
  if (args[0] === "login")
    fs.writeFileSync(credentials, '[registry]\ntoken = "cio-fake"\n');
  if (args[0] === "logout") fs.rmSync(credentials, { force: true });
  if (
    command === "publish" &&
    process.env.FAKE_CARGO_PUBLISH === "fail"
  ) {
    console.error("[fake cargo] Simulating a registry publish failure");
    process.exit(101);
  }
}
if (tool === "npx" && args.includes("trust")) {
  if (args.includes("--json")) {
    console.error("npm error code E404");
    console.error(
      "npm error 404 Not Found - GET https://registry.npmjs.org/-/v1/done?authId=fake",
    );
    process.exit(1);
  }
  console.log("Authenticate your account at:");
  console.log(process.env.FAKE_NPM_APPROVAL_URL || "https://www.npmjs.com/auth/cli/fake-trust");
  waitForBrowser("browser-approval");
  if (command.includes("trust github")) {
    if (process.env.FAKE_TRUST_GITHUB === "fail") process.exit(1);
    set("trusted", true);
    console.log(
      "Trust configuration created successfully for pipeline-app with the following settings:",
    );
  }
  if (command.includes("trust github") || flag("trusted"))
    console.log(
      "\ntype: \u001b[32mgithub\u001b[39m\nid: \u001b[32mfake-id\u001b[39m\nfile: \u001b[32mrelease.yml\u001b[39m\nrepository: \u001b[32macme/pipeline-app\u001b[39m\npermissions: publish\n",
    );
  else console.log("No trust configurations found for package (pipeline-app)");
}
if (tool === "git") {
  if (process.env.FAKE_STAGE && command === "rev-parse HEAD") console.log("b".repeat(40));
  // Dedicated browser smoke profiles live outside the fixture repository.
  if (command === "rev-parse --show-toplevel") process.exit(128);
  if (process.env.FAKE_TRANSFER_METADATA) {
    if (args[0] === "remote") console.log("https://github.com/acme/pipeline-app.git");
    if (args[0] === "fetch") fs.writeFileSync(state + "/fetched-ref", args[2]);
    if (args[0] === "show") {
      const ref = fs.readFileSync(state + "/fetched-ref", "utf8");
      const correct = process.env.FAKE_TRANSFER_METADATA === "correct" ||
        (process.env.FAKE_TRANSFER_METADATA === "fixed-main" && ref === "main");
      console.log(JSON.stringify({name:"pipeline-app",version:"0.1.0",repository:{url:`git+https://github.com/${correct ? "acme" : "old"}/pipeline-app.git`,directory:"js"}}));
    }
  }
  if (args[0] === "worktree" && args[1] === "add") {
    const checkout = args.includes("-b") ? args[4] : args[3];
    fs.mkdirSync(checkout, { recursive: true });
    for (const entry of ["package.json", "Cargo.toml", "bin"])
      if (fs.existsSync(entry))
        fs.cpSync(entry, path.join(checkout, entry), { recursive: true });
  }
  if (args[0] === "worktree" && args[1] === "remove")
    fs.rmSync(args[3], { recursive: true, force: true });
}
if (tool === "gh") {
  if (process.env.FAKE_TRANSFER && args.includes(".full_name")) console.log("acme/pipeline-app");
  if(args.includes(".sha") && command.includes("/commits/")) console.log("original-sha");
  if (args.includes(".default_branch")) console.log("main");
  if (process.env.FAKE_TRANSFER_METADATA && command.startsWith("pr create")) console.log("https://github.com/acme/pipeline-app/pull/100");
  if (/^api (?:-X (?:POST|PUT) )?repos\/[^ ]+\/pages\b/.test(command)) {
    if (command.includes("-X ")) set("pages", true);
    const site = flag("pages") ? "workflow" : process.env.FAKE_PAGES;
    if (site === "missing") {
      console.log('{"message":"Not Found","status":"404"}');
      console.error("gh: Not Found (HTTP 404)");
      process.exit(1);
    }
    console.log(
      JSON.stringify({
        build_type: site === "legacy" ? "legacy" : "workflow",
        html_url: "https://acme.github.io/demo/",
      }),
    );
  }
  if (command.startsWith("secret list"))
    console.log(
      JSON.stringify(
        (process.env.FAKE_REPO_TOKEN_NAMES ?? "NPM_TOKEN")
          .split(",")
          .map((name) => ({ name })),
      ),
    );
  if (command === "auth status --json hosts")
    console.log(
      JSON.stringify({
        hosts: {
          "github.com": [
            {
              state: "success",
              active: true,
              host: "github.com",
              login: "octo",
              scopes: "repo, workflow",
            },
          ],
        },
      }),
    );
  if (args.includes("--include")) {
    const resource = args.at(-1);
    const send = doc => console.log("HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify(doc));
    if (/^repos\/[^/]+\/[^/]+$/.test(resource)) send({default_branch:"main"});
    if (resource.includes("/commits/")) send({sha:"original-sha"});
    if (resource.includes("/runs?")) {
      const query = new URLSearchParams(resource.split("?")[1]);
      const event = query.get("event");
      const failed = process.env.FAKE_RELEASE_RUN === "failed-publish";
      const id = failed ? 42 : 41;
      const fixture = process.env.FAKE_RELEASE_RUN === "mixed"
        ? JSON.parse(fs.readFileSync(path.join(process.env.FAKE_STATE, "release-runs.json"), "utf8"))
        : [{databaseId:id, event:"push", headBranch:"main", headSha:"original-sha",
           conclusion: failed ? "failure" : "success", status:"completed", createdAt:"2026-10-10T09:00:00Z",
           url:`https://github.com/acme/pipeline-app/actions/runs/${id}`}];
      send({workflow_runs: fixture.filter(run => run.event === event && run.headBranch === query.get("branch"))
        .slice(0, Number(query.get("per_page"))).map(run => ({
          id:run.databaseId, event, head_branch:run.headBranch, head_sha:run.headSha,
          created_at:run.createdAt, html_url:run.url, conclusion:run.conclusion, status:run.status,
        }))});
    }
  }
  if(args.includes("--include") && command.includes("/jobs?")){
    const failed=process.env.FAKE_RELEASE_RUN;
    if (failed==="mixed" && command.includes("/runs/200/")) {
      console.log('HTTP/2.0 200 OK\r\n\r\n{"jobs":[{"name":"Release","conclusion":"success"}]}');
      process.exit(0);
    }
    const lint=failed==="mixed"&&!/runs\/(42|41)\//.test(command);
    console.log("HTTP/2.0 200 OK\r\n\r\n"+JSON.stringify({jobs:[{name:lint?"lint":"release-preflight",conclusion:failed?"failure":"success"}]}));
  }
  if (command.startsWith("run list")) {
    if (process.env.FAKE_RELEASE_RUN === "mixed") {
      const fixture = JSON.parse(fs.readFileSync(path.join(process.env.FAKE_STATE, "release-runs.json"), "utf8"));
      const branch = args.includes("--branch") ? args[args.indexOf("--branch") + 1] : null;
      const event = args.includes("--event") ? args[args.indexOf("--event") + 1] : null;
      const limit = Number(args[args.indexOf("--limit") + 1]);
      console.log(JSON.stringify(fixture.filter(run => (!branch || run.headBranch === branch) && (!event || run.event === event)).slice(0, limit)));
      process.exit(0);
    }
    const failed = process.env.FAKE_RELEASE_RUN === "failed-publish";
    const id = failed ? 42 : 41;
    console.log(
      JSON.stringify([
        {
          databaseId: id,
          conclusion: failed ? "failure" : "success",
          headBranch: "main",
          event: args.includes("--event") ? args[args.indexOf("--event") + 1] : "push",
          createdAt: "2026-10-10T09:00:00Z",
          headSha:"original-sha",
          status: "completed",
          url: `https://github.com/acme/pipeline-app/actions/runs/${id}`,
        },
      ]),
    );
  }
  if (command.startsWith("run view") && command.includes("--log-failed")) {
    if (process.env.FAKE_RELEASE_RUN === "mixed") {
      console.log(args[2] === "42" ? "release-preflight\tCheck\tnpm refused the OIDC package exchange (404) -- the trusted publisher on npmjs.com does not match" : "lint\tCheck\tmissing changeset");
      process.exit(0);
    }
    console.log("release\tPublish\tnpm rejected the OIDC exchange for pipeline-app (404)");
    console.log(
      "release\tPublish\tnpm error 404 Not Found - PUT https://registry.npmjs.org/pipeline-app",
    );
  }
  if (command.startsWith("run view") && args.includes("--json")) {
    const failed = process.env.FAKE_RELEASE_RUN;
    console.log(JSON.stringify({ jobs: [{ name: failed === "mixed" && !["42", "41"].includes(args[2]) ? "lint" : "release-preflight", conclusion: failed ? "failure" : "success" }] }));
  }
}
