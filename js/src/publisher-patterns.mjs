import { stripComments } from "./source-code.mjs";

/** Registries whose trusted publisher is bound to a workflow file. */
export const TRUSTED_REGISTRIES = Object.freeze([
  "npm",
  "crates-io",
  "pypi",
  "rubygems",
  "nuget",
  "jsr",
]);

export const JOB_PATTERNS = new Map([
  ["rubygems", /\bgem\s+push\b|rubygems\/release-gem/],
  ["nuget", /\bdotnet\s+nuget\s+push\b|PRM_NUGET_OIDC|\bnuget\s+push\b/i],
  ["jsr", /\bdeno\s+publish\b|\bjsr\s+publish\b/],
  ["docker-hub", /docker\/login-action|\bdocker\s+(?:login|push)\b/],
  [
    "maven-central",
    /(?:\.\/|\b)mvnw?\s+(?:-\S+\s+)*deploy\b|(?:\.\/|\b)(?:gradlew?|(?:bash\s+)?[\w./-]*gradle[\w-]*\.sh)\s+(?:-\S+\s+)*publish(?:ToMavenCentral|AndReleaseToMavenCentral|AllPublicationsTo\w+|ToSonatype)?\b/,
  ],
  ["vscode-marketplace", /\bvsce\s+publish\b/],
  ["open-vsx", /\bovsx\s+publish\b/],
  [
    "chrome-web-store",
    /chrome-webstore-upload|chrome-web-store|chromewebstore/,
  ],
  [
    "npm",
    /\b(?:npm|pnpm)\s+(?:-r\s+|--recursive\s+)?(?:stage\s+)?publish\b|\byarn\s+npm\s+publish\b|\bchangeset\s+publish\b|changesets\/action\/publish@|JS-DevTools\/npm-publish/,
  ],
  [
    "crates-io",
    /\bcargo\s+(?:\+\S+\s+)?(?:workspaces\s+|ws\s+)?publish\b|katyo\/publish-crates/,
  ],
  [
    "pypi",
    /pypa\/gh-action-pypi-publish|\b(?:python(?:3(?:\.\d+)?)?\s+-m\s+)?twine\s+upload\b|\b(?:uv|poetry|hatch|flit|pdm)\s+publish\b/,
  ],
]);

// Scripts usually pass the subcommand as a separate argument, as in
// `spawnSync("npm", ["publish"])` or `Command::new("cargo")` followed by
// `.arg("publish")` within the next few lines.
export const SCRIPT_WINDOW = 12;
export const SCRIPT_PATTERNS = new Map([
  ["rubygems", [/\bgem\b/, /["'`]push["'`]/]],
  ["nuget", [/\b(?:dotnet|nuget)\b/, /["'`]push["'`]/]],
  ["jsr", [/\b(?:deno|jsr)\b/, /["'`]publish["'`]/]],
  [
    "maven-central",
    [/\b(?:mvnw?|gradlew?)\b/, /["'`](?:deploy|publish\w*)["'`]/],
  ],
  ["vscode-marketplace", [/\bvsce\b/, /["'`]publish["'`]/]],
  ["open-vsx", [/\bovsx\b/, /["'`]publish["'`]/]],
  ["npm", [/\b(?:npm|pnpm|yarn)\b/, /["'`]publish["'`]/]],
  ["crates-io", [/\bcargo\b/, /["'`]publish["'`]/]],
  [
    "pypi",
    [/\b(?:twine|uv|poetry|hatch|flit|pdm)\b/, /["'`](?:upload|publish)["'`]/],
  ],
]);

const TOKEN_SECRETS = new Map([
  ["rubygems", ["GEM_HOST_API_KEY", "RUBYGEMS_API_KEY"]],
  ["nuget", ["NUGET_API_KEY", "NUGET_TOKEN"]],
  ["jsr", ["JSR_TOKEN"]],
  ["docker-hub", ["DOCKERHUB_TOKEN", "DOCKER_HUB_TOKEN", "DOCKER_PASSWORD"]],
  [
    "maven-central",
    [
      "MAVEN_CENTRAL_TOKEN",
      "MAVEN_CENTRAL_PASSWORD",
      "OSSRH_TOKEN",
      "OSSRH_PASSWORD",
      "SONATYPE_TOKEN",
      "CENTRAL_TOKEN",
    ],
  ],
  ["vscode-marketplace", ["VSCE_PAT", "VSCE_TOKEN"]],
  ["open-vsx", ["OVSX_PAT", "OVSX_TOKEN"]],
  [
    "chrome-web-store",
    ["CHROME_WEB_STORE_REFRESH_TOKEN", "CHROME_REFRESH_TOKEN"],
  ],
  ["npm", ["NPM_TOKEN", "NPM_AUTH_TOKEN"]],
  [
    "crates-io",
    ["CARGO_TOKEN", "CARGO_REGISTRY_TOKEN", "CRATES_IO_TOKEN", "CRATES_TOKEN"],
  ],
  ["pypi", ["PYPI_TOKEN", "PYPI_API_TOKEN", "PYPI_PASSWORD", "TWINE_PASSWORD"]],
]);

const TRUSTED_PUBLISHING_HINTS = new Map([
  ["npm", "npm trusted publishing (`id-token: write` and npm 11.5.1 or newer)"],
  [
    "crates-io",
    "crates.io trusted publishing (`rust-lang/crates-io-auth-action` with `id-token: write`)",
  ],
  [
    "pypi",
    "PyPI trusted publishing (`pypa/gh-action-pypi-publish` with `id-token: write`)",
  ],
]);

/** List token secrets that trusted publishing makes unnecessary. */
export function tokenSecrets(workflows, registry) {
  const names = TOKEN_SECRETS.get(registry) ?? [];
  const found = [];
  for (const workflow of workflows) {
    const lines = stripComments(workflow.contents)
      .split(/\r?\n/)
      .filter((line) => !/^\s*#/.test(line));
    for (const name of names) {
      if (
        lines.some((line) => new RegExp(`\\bsecrets\\.${name}\\b`).test(line))
      ) {
        found.push({ workflow: workflow.name, secret: name });
      }
    }
  }
  return found;
}

/** Explains how to replace a long-lived token secret with trusted publishing. */
export function tokenSecretWarning(registry, { workflow, secret }) {
  return TRUSTED_REGISTRIES.includes(registry)
    ? `${workflow} reads secrets.${secret}; publish with ${TRUSTED_PUBLISHING_HINTS.get(registry) ?? `${registry} trusted publishing (id-token: write)`} and retain a rotated token as fallback`
    : `${workflow} reads secrets.${secret}; ensure a scoped expiring publishing token through gh-manager`;
}

/** Names of the long-lived token secrets that trusted publishing replaces. */
export function registryTokenSecrets(registry) {
  return TOKEN_SECRETS.get(registry) ?? [];
}
