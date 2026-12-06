import { tokenSecrets } from "./publishers.mjs";
import { stripComments } from "./source-code.mjs";
import { grantsPackagesWrite, publishingWorkflow } from "./workflows.mjs";

export const CONTAINER_FILES = new Set(["Dockerfile", "Containerfile"]);

const HOSTS = new Map([
  ["docker-hub", "docker\\.io"],
  ["ghcr", "ghcr\\.io"],
]);

const DOCKER_HUB_OIDC = /\bDOCKERHUB_OIDC_CONNECTIONID\b/;
const DOCKER_HUB_TOKEN =
  /secrets\.(?:DOCKERHUB_TOKEN|DOCKER_HUB_TOKEN|DOCKER_PASSWORD)\b/;

/**
 * Docker Hub supports GitHub OIDC connections; docker/login-action exchanges
 * the job's identity when DOCKERHUB_OIDC_CONNECTIONID is set. A token secret
 * can remain as the fallback.
 */
export function dockerHubAuthentication(contents) {
  const text = stripComments(contents);
  if (!DOCKER_HUB_OIDC.test(text)) {
    return null;
  }
  const idToken = /id-token:\s*write|permissions:\s*write-all/.test(text);
  const token = DOCKER_HUB_TOKEN.test(text);
  return {
    trusted: idToken,
    policy: idToken
      ? token
        ? "oidc-with-token-fallback"
        : "oidc-only"
      : "authentication-unverified",
    idToken,
    token,
  };
}

/**
 * Describes Docker Hub and GHCR images built from a Dockerfile and pushed by a
 * GitHub Actions workflow.
 */
export function containerPackages(dockerfiles, workflows, coordinates) {
  if (dockerfiles.length === 0) {
    return [];
  }
  const manifest = [...dockerfiles].sort(
    (left, right) =>
      left.split("/").length - right.split("/").length ||
      left.localeCompare(right),
  )[0];
  const packages = [];
  for (const [registry, host] of HOSTS) {
    const workflow = publishingWorkflow(workflows, registry);
    if (!workflow) {
      continue;
    }
    const contents = stripComments(workflow.contents);
    const name =
      (registry === "docker-hub" ? dockerHubImage(contents) : null) ??
      literalImage(contents, host) ??
      defaultImage(coordinates);
    const item = {
      registry,
      name: name ?? "unknown-image",
      version: null,
      manifest,
      publishable: Boolean(name),
      workflow: workflow.name,
    };
    const secrets = tokenSecrets(workflows, registry);
    if (secrets.length) {
      item.token_secrets = [...new Set(secrets.map((secret) => secret.secret))];
    }
    if (registry === "docker-hub") {
      const authentication = dockerHubAuthentication(workflow.contents);
      if (authentication) {
        item.trusted_publishing = authentication.trusted;
        item.publishing_policy = authentication.policy;
        if (!authentication.idToken) {
          item.warnings = [
            ...(item.warnings ?? []),
            `${workflow.name} reads DOCKERHUB_OIDC_CONNECTIONID but does not grant id-token: write, so docker/login-action cannot exchange the GitHub identity for a Docker Hub token`,
          ];
        }
      }
    }
    if (!name) {
      item.problems = [
        "the image name could not be derived from the workflow or a GitHub remote",
      ];
    }
    if (registry === "ghcr" && !grantsPackagesWrite(workflow.contents)) {
      item.warnings = [
        `${workflow.name} does not grant packages: write, so GITHUB_TOKEN cannot push to ghcr.io`,
      ];
    }
    packages.push(item);
  }
  return packages;
}

function literalImage(contents, host) {
  const match = new RegExp(
    `\\b${host}/([a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._/-]*[a-z0-9])`,
    "i",
  ).exec(contents);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Docker Hub workflows usually keep the image in DOCKERHUB_IMAGE instead of a
 * docker.io literal, as in `env: { DOCKERHUB_IMAGE: acme/app }`.
 */
function dockerHubImage(contents) {
  const match =
    /^\s*DOCKERHUB_IMAGE\s*:\s*["']?([a-z0-9][a-z0-9._/-]*)["']?\s*$/im.exec(
      contents,
    );
  const image = match?.[1];
  return image && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(image)
    ? image.toLowerCase()
    : null;
}

function defaultImage({ github_owner, github_repository }) {
  return github_owner && github_repository
    ? `${github_owner}/${github_repository}`.toLowerCase()
    : null;
}
