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
  const packages = [];
  for (const [registry, host] of HOSTS) {
    const workflow = publishingWorkflow(workflows, registry);
    if (!workflow) {
      continue;
    }
    const contents = stripComments(workflow.contents);
    const context =
      /^\s*context:\s*["']?(?:\.\/)?([\w./-]+)\/?["']?\s*$/m
        .exec(contents)?.[1]
        ?.replace(/\/$/, "") ?? ".";
    const file =
      /^\s*file:\s*["']?(?:\.\/)?([\w./-]*(?:Dockerfile|Containerfile))["']?\s*$/m.exec(
        contents,
      )?.[1];
    const manifest = dockerfiles.find((path) =>
      file
        ? path === file
        : path ===
          (context === "." ? "" : `${context}/`) + path.split("/").at(-1),
    );
    if (!manifest) {
      continue;
    }
    const gated =
      registry === "docker-hub" && /vars\.DOCKERHUB_IMAGE\b/.test(contents);
    const name = gated
      ? null
      : ((registry === "docker-hub" ? dockerHubImage(contents) : null) ??
        literalImage(contents, host) ??
        defaultImage(coordinates));
    const item = {
      registry,
      name: name ?? "unknown-image",
      version: null,
      manifest,
      publishable: Boolean(name),
      workflow: workflow.name,
      ...(context === "." ? {} : { container_context: context }),
      ...(gated ? { docker_gate: "indeterminate" } : {}),
    };
    const secrets = tokenSecrets(workflows, registry);
    if (secrets.length) {
      item.token_secrets = [...new Set(secrets.map((secret) => secret.secret))];
    }
    if (registry === "docker-hub") {
      const authentication = dockerHubAuthentication(workflow.contents);
      if (authentication) {
        item.workflow_oidc = authentication.trusted;
        item.publishing_policy = authentication.policy;
        if (!authentication.idToken) {
          item.warnings = [
            ...(item.warnings ?? []),
            `${workflow.name} reads DOCKERHUB_OIDC_CONNECTIONID but does not grant id-token: write, so docker/login-action cannot exchange the GitHub identity for a Docker Hub token`,
          ];
        }
      }
    }
    if (gated) {
      item.problems = ["DOCKERHUB_IMAGE configuration is indeterminate"];
    } else if (!name) {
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

const DOCKER_HUB_IMAGE =
  /^\s*(?:DOCKERHUB_IMAGE|IMAGE_NAME)\s*:\s*["']?(?:docker\.io\/)?([a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*)["']?\s*$/im;

/**
 * Docker Hub workflows keep the image in DOCKERHUB_IMAGE, or in IMAGE_NAME
 * alongside a docker.io registry, as in `IMAGE_NAME: acme/app`. Ignore
 * fully-qualified other registries so a GHCR image is not mistaken for one.
 */
function dockerHubImage(contents) {
  const match = DOCKER_HUB_IMAGE.exec(contents);
  const image = match?.[1];
  if (!image || /^(?:ghcr\.io|quay\.io|mcr\.microsoft\.com)\//i.test(image)) {
    return null;
  }
  return image.toLowerCase();
}

function defaultImage({ github_owner, github_repository }) {
  return github_owner && github_repository
    ? `${github_owner}/${github_repository}`.toLowerCase()
    : null;
}

export async function resolveDockerImage(item, options) {
  if (!item.docker_gate) {
    return;
  }
  item.publishable = false;
  item.name = "unknown-image";
  item.docker_gate = "indeterminate";
  item.problems = ["DOCKERHUB_IMAGE configuration is indeterminate"];
  if (!options.slug) {
    return;
  }
  try {
    const github =
      options.github ?? (await import("./github.mjs")).githubServices(options);
    const { verified, value } = await github
      .variables({ repo: options.slug })
      .effective("DOCKERHUB_IMAGE");
    if (!verified) {
      return;
    }
    if (!value) {
      item.docker_gate = "disabled";
      item.problems = [
        "Docker publishing disabled because DOCKERHUB_IMAGE is unset",
      ];
      return;
    }
    const image = dockerHubImage(`DOCKERHUB_IMAGE: ${value}`);
    if (!image || /[\r\n]/.test(value)) {
      return;
    }
    item.docker_gate = "enabled";
    item.publishable = true;
    item.name = image;
    delete item.problems;
  } catch {
    /* No permission to establish the effective value. */
  }
}
